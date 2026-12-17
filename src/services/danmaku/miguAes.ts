/**
 * 咪咕弹幕网关的 AES-256-ECB 解密
 *
 * 网关响应是 Base64(AES-256-ECB(PKCS#7, JSON 明文))；密钥是网关内置的 32 字节 Base64 常量，
 * 逐半字节按固定置换表替换后才得实际 AES 密钥。Web Crypto 不提供 ECB，项目又不引加密库，
 * 故这里只实现解密侧 AES；口径来自 danmu_api 的 migu-util.js（2026-12-17 实网探测验证）。
 */
import { base64ToBytes } from './nativeHttp';

const GATEWAY_KEY_B64 = 'vwwLu7e6ug4HAQMAug8CsA8HD7oHDwuxAg4HAQG6DLA=';
const KEY_NIBBLE_SUBSTITUTION = [3, 5, 7, 0, 15, 10, 13, 1, 11, 14, 4, 6, 9, 12, 8, 2];

function gfMul(a: number, b: number): number {
  let result = 0;
  let left = a;
  let right = b;
  for (let i = 0; i < 8; i += 1) {
    if ((right & 1) !== 0) result ^= left;
    left = (left & 0x80) !== 0 ? ((left << 1) ^ 0x1b) & 0xff : (left << 1) & 0xff;
    right >>>= 1;
  }
  return result;
}

function gfPow(base: number, exponent: number): number {
  let result = 1;
  let current = base;
  let power = exponent;
  while (power > 0) {
    if ((power & 1) !== 0) result = gfMul(result, current);
    current = gfMul(current, current);
    power >>= 1;
  }
  return result;
}

function buildSbox(): { forward: Uint8Array; inverse: Uint8Array } {
  const forward = new Uint8Array(256);
  const inverse = new Uint8Array(256);
  for (let value = 0; value < 256; value += 1) {
    const base = value === 0 ? 0 : gfPow(value, 254);
    const rot = (amount: number): number => ((base << amount) | (base >>> (8 - amount))) & 0xff;
    const substituted = base ^ rot(1) ^ rot(2) ^ rot(3) ^ rot(4) ^ 0x63;
    forward[value] = substituted;
    inverse[substituted] = value;
  }
  return { forward, inverse };
}

const SBOX = buildSbox();
const MUL9 = new Uint8Array(256);
const MUL11 = new Uint8Array(256);
const MUL13 = new Uint8Array(256);
const MUL14 = new Uint8Array(256);
for (let value = 0; value < 256; value += 1) {
  MUL9[value] = gfMul(value, 9);
  MUL11[value] = gfMul(value, 11);
  MUL13[value] = gfMul(value, 13);
  MUL14[value] = gfMul(value, 14);
}

function subWord(word: number): number {
  return (
    ((SBOX.forward[(word >>> 24) & 0xff] << 24) |
      (SBOX.forward[(word >>> 16) & 0xff] << 16) |
      (SBOX.forward[(word >>> 8) & 0xff] << 8) |
      SBOX.forward[word & 0xff]) >>>
    0
  );
}

/** AES-256 密钥扩展：8 个初始字 → 60 字（15 组轮密钥） */
function expandKey(key: Uint8Array): Uint8Array {
  const words = new Uint32Array(60);
  for (let i = 0; i < 8; i += 1) {
    words[i] = ((key[i * 4] << 24) | (key[i * 4 + 1] << 16) | (key[i * 4 + 2] << 8) | key[i * 4 + 3]) >>> 0;
  }
  let rcon = 1;
  for (let i = 8; i < 60; i += 1) {
    let temp = words[i - 1];
    if (i % 8 === 0) {
      temp = (subWord(((temp << 8) | (temp >>> 24)) >>> 0) ^ (rcon << 24)) >>> 0;
      rcon = gfMul(rcon, 2);
    } else if (i % 8 === 4) {
      temp = subWord(temp);
    }
    words[i] = (words[i - 8] ^ temp) >>> 0;
  }
  const roundKeys = new Uint8Array(240);
  for (let i = 0; i < 60; i += 1) {
    roundKeys[i * 4] = (words[i] >>> 24) & 0xff;
    roundKeys[i * 4 + 1] = (words[i] >>> 16) & 0xff;
    roundKeys[i * 4 + 2] = (words[i] >>> 8) & 0xff;
    roundKeys[i * 4 + 3] = words[i] & 0xff;
  }
  return roundKeys;
}

function addRoundKey(state: Uint8Array, roundKeys: Uint8Array, round: number): void {
  const base = round * 16;
  for (let i = 0; i < 16; i += 1) state[i] ^= roundKeys[base + i];
}

function invShiftRows(state: Uint8Array): void {
  const row = new Uint8Array(4);
  for (let r = 1; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) row[c] = state[c * 4 + r];
    for (let c = 0; c < 4; c += 1) state[c * 4 + r] = row[(c + 4 - r) % 4];
  }
}

function invSubBytes(state: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) state[i] = SBOX.inverse[state[i]];
}

function invMixColumns(state: Uint8Array): void {
  for (let c = 0; c < 4; c += 1) {
    const i = c * 4;
    const a = state[i];
    const b = state[i + 1];
    const d = state[i + 2];
    const e = state[i + 3];
    state[i] = MUL14[a] ^ MUL11[b] ^ MUL13[d] ^ MUL9[e];
    state[i + 1] = MUL9[a] ^ MUL14[b] ^ MUL11[d] ^ MUL13[e];
    state[i + 2] = MUL13[a] ^ MUL9[b] ^ MUL14[d] ^ MUL11[e];
    state[i + 3] = MUL11[a] ^ MUL13[b] ^ MUL9[d] ^ MUL14[e];
  }
}

function decryptBlock(block: Uint8Array, offset: number, roundKeys: Uint8Array, out: Uint8Array, outOffset: number): void {
  const state = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) state[i] = block[offset + i];
  addRoundKey(state, roundKeys, 14);
  for (let round = 13; round >= 1; round -= 1) {
    invShiftRows(state);
    invSubBytes(state);
    addRoundKey(state, roundKeys, round);
    invMixColumns(state);
  }
  invShiftRows(state);
  invSubBytes(state);
  addRoundKey(state, roundKeys, 0);
  for (let i = 0; i < 16; i += 1) out[outOffset + i] = state[i];
}

function deriveGatewayKey(): Uint8Array {
  const source = base64ToBytes(GATEWAY_KEY_B64);
  const key = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    const value = source[i] ?? 0;
    key[i] = ((KEY_NIBBLE_SUBSTITUTION[value >>> 4] ?? 0) << 4) | (KEY_NIBBLE_SUBSTITUTION[value & 0x0f] ?? 0);
  }
  return key;
}

const ROUND_KEYS = expandKey(deriveGatewayKey());

/** Base64 密文 → UTF-8 明文；长度、填充或字节非法时抛错（调用方按单窗口失败跳过） */
export function decryptMiguBarrage(encrypted: string): string {
  const compact = encrypted.replace(/\s+/g, '');
  if (compact.length === 0) throw new Error('咪咕弹幕密文为空');
  const cipher = base64ToBytes(compact);
  if (cipher.length % 16 !== 0) throw new Error('咪咕弹幕密文长度非法');
  const plain = new Uint8Array(cipher.length);
  for (let offset = 0; offset < cipher.length; offset += 16) {
    decryptBlock(cipher, offset, ROUND_KEYS, plain, offset);
  }
  const pad = plain[plain.length - 1] ?? 0;
  if (pad < 1 || pad > 16 || pad > plain.length) throw new Error('咪咕弹幕密文填充非法');
  for (let i = plain.length - pad; i < plain.length; i += 1) {
    if (plain[i] !== pad) throw new Error('咪咕弹幕密文填充非法');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(plain.subarray(0, plain.length - pad));
}
