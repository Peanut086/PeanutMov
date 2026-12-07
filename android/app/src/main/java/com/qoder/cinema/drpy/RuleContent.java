package com.qoder.cinema.drpy;

import java.util.regex.Pattern;

/**
 * P2-8：判定「拉回来的字节到底像不像 JS」的唯一口径。
 *
 * <p>真机 12-07 的 drpy 报错把「镜像返回错误页」和「规则脚本本身写坏」混成了同一件事：
 * {@code 规则加载失败: expecting '(' at catvod_bundle.js:3}。前一句其实是 QuickJS 在说「我拿到的是别的东西」，
 * 但报错只指到拼接产物，看不出是哪一个模块坏了——{@code gh-proxy.com} 这类镜像在源站限流时会
 * 200 返回一页 HTML，被当模块拼进产物后就是这种无定位的语法错（当日没留下响应内容，
 * 截断的 JS 同样会报在这一行，所以这是候选原因之一，不是那条日志的定论）。
 *
 * <p>判定只认三种形态，宁可漏判不可误判（误判会把一条能用的规则说成坏的）：
 * <ul>
 *   <li>空内容——0 字节的落盘失败；</li>
 *   <li>HTML 开头——门户页/错误页。文案固定为「返回的是 HTML 页面而非 JS 源码」，
 *       TS 侧账本按这句把镜像故障排除在「坏规则」之外
 *       （{@code spiderLoadLedger.classifyDeterministicLoadFailure}）；</li>
 *   <li>纯文本状态行——GitHub raw 缺失文件回 {@code 404: Not Found}，不是 HTML，逃过上一条。</li>
 * </ul>
 *
 * <p>只看头部：规则正文里出现 `<html` 是字符串字面量而非文档开头，所以调用方传首块就够，
 * 不必把 8MB 全文过一遍。
 */
public final class RuleContent {

    /** 状态行形态的错误体：`404: Not Found`、`403 Forbidden`、`502 Bad Gateway` */
    private static final Pattern STATUS_BODY = Pattern.compile("^\\d{3}[:\\s]+\\w[^\\n]{0,80}$");

    private RuleContent() {
    }

    /**
     * 内容头部 → 问题描述；返回 null 表示看不出问题。
     *
     * @param head 文件/响应的前若干字符（不必是全文）
     */
    public static String problem(String head) {
        if (head == null || head.isEmpty()) return "内容为空";
        String text = head;
        // BOM 是 U+FEFF，trim() 去不掉（只去 <= ' '），带 BOM 的 HTML 页会骗过首字符判断
        if (text.charAt(0) == '\uFEFF') text = text.substring(1);
        String trimmed = text.trim();
        if (trimmed.isEmpty()) return "内容为空";
        String lower = trimmed.toLowerCase();
        if (trimmed.charAt(0) == '<' || lower.startsWith("<!doctype") || lower.startsWith("<html")) {
            return "返回的是 HTML 页面而非 JS 源码";
        }
        int newline = trimmed.indexOf('\n');
        String firstLine = (newline >= 0 ? trimmed.substring(0, newline) : trimmed).trim();
        if (STATUS_BODY.matcher(firstLine).matches()) {
            return "返回的是错误提示而非 JS 源码（首行: " + abbreviate(firstLine) + "）";
        }
        return null;
    }

    private static String abbreviate(String value) {
        return value.length() <= 60 ? value : value.substring(0, 60) + "…";
    }
}
