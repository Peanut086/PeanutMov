package com.qoder.cinema.drpy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * P2-8：下载物内容判定的判定表。
 *
 * <p>这个类决定「镜像返回的错误页」会不会被当模块拼进 QuickJS 产物，因此两类都要钉：
 * 该拦的拦住（HTML / 状态行 / 空），不该拦的别误判（真规则源码的各种开头）。
 * 误判的代价是把一条能用的规则说成坏的，比漏判更难排查。
 */
public class RuleContentTest {

    @Test
    public void jsModuleHeadsPass() {
        assertNull(RuleContent.problem("import {_} from '../lib/cat.js';\nclass A {}\n"));
        assertNull(RuleContent.problem("export default {\n  key: 'x',\n};\n"));
        assertNull(RuleContent.problem("// drpy2.min.js\nvar $ = {};\n"));
        assertNull(RuleContent.problem("/* 打包产物 */\n!function(){}();\n"));
        // minify 后整份挤在一行、开头就是表达式，也照样放行
        assertNull(RuleContent.problem("const a=1;function b(){return a};"));
    }

    /** BOM 只在开头有意义：带 BOM 的 JS 仍是 JS */
    @Test
    public void bomPrefixedJsStillPasses() {
        assertNull(RuleContent.problem("\uFEFFimport x from './a.js';"));
    }

    @Test
    public void htmlPagesAreRejected() {
        assertEquals("返回的是 HTML 页面而非 JS 源码", RuleContent.problem("<!DOCTYPE html>\n<html>"));
        assertEquals("返回的是 HTML 页面而非 JS 源码", RuleContent.problem("<html lang=\"zh\">"));
        // 前导空白不改变判定
        assertEquals("返回的是 HTML 页面而非 JS 源码", RuleContent.problem("   \n<html>"));
        // 带 BOM 的 HTML 页会骗过"首字符"判断，BOM 要先剥掉
        assertEquals("返回的是 HTML 页面而非 JS 源码", RuleContent.problem("\uFEFF<html>"));
        // 任何 `<` 开头的文档形态都算错误页（镜像偶尔回 `<?xml` 的限流页）
        assertTrue(RuleContent.problem("<div class=\"err\">404</div>").startsWith("返回的是 HTML"));
    }

    /**
     * HTML 那句文案是跨层契约，不能改写：
     * {@code DrpyPlugin.loadRuleCode} 用 {@code startsWith("返回的是 HTML")} 分流成
     * {@code HtmlResponseException}（上层据此回退 ext 规则文件），
     * {@code spiderLoadLedger.classifyDeterministicLoadFailure} 用 {@code /HTML\s*页面/i}
     * 把镜像故障排除在「坏规则」账本之外。
     */
    @Test
    public void htmlWordingIsTheContractDownstreamMatchesOn() {
        String message = RuleContent.problem("<html>");
        assertTrue(message.startsWith("返回的是 HTML"));
        assertTrue(message.contains("HTML 页面"));
    }

    /** GitHub raw 缺失文件回的是纯文本 `404: Not Found`，不是 HTML，HTML 判定逃得过 */
    @Test
    public void plainTextStatusBodiesAreRejected() {
        assertNotNull(RuleContent.problem("404: Not Found"));
        assertNotNull(RuleContent.problem("503 Service Unavailable"));
        assertNotNull(RuleContent.problem("403 Forbidden\n"));
        assertTrue(RuleContent.problem("404: Not Found").contains("404: Not Found"));
    }

    @Test
    public void emptyContentIsRejected() {
        assertEquals("内容为空", RuleContent.problem(""));
        assertEquals("内容为空", RuleContent.problem(null));
        assertEquals("内容为空", RuleContent.problem("   \n\t "));
        // 只有 BOM 的文件同样什么都不是
        assertEquals("内容为空", RuleContent.problem("\uFEFF"));
    }

    /**
     * 不误判：JS 里出现数字冒号、或正文中提到 html，都不该被拦。
     * 判定只看头部首行，不看全文——这条钉住的是「规则正文里写 `'<html'`」的场景。
     */
    @Test
    public void jsBodiesMentioningHtmlOrNumbersPass() {
        assertNull(RuleContent.problem("var tip = '返回的是 HTML 页面而非 JS 源码';"));
        assertNull(RuleContent.problem("function f() { return '<html></html>'; }"));
        assertNull(RuleContent.problem("var m = { 1: 'a', 2: 'b' };"));
    }

    /** 状态行判定要求整行形如 `NNN: 文本`，长行不当错误体（真实 JS 首行可能很长） */
    @Test
    public void longFirstLineIsNotTreatedAsStatusBody() {
        String longLine = "404: " + "x".repeat(400);
        assertNull(RuleContent.problem(longLine));
    }
}
