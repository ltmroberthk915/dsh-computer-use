// lib/browser/setup-page.js — the one page a human opens to pair a browser.
//
// Scope, stated because upstream's equivalent did more: this page pairs a
// browser and shows the extension folder. No annotation toolbar, no app or
// connector management, no network capture — those were separate upstream
// features and are not part of this plugin.
//
// Served per response with a fresh CSP nonce. `default-src 'none'` means the page
// cannot fetch, frame or embed anything but its own `/auth/session` and
// `/setup/pair` posts; the only script is the invitation exchange plus the copy
// buttons, both inline under the nonce.

import { approvalScript } from './approval.js'

function escapeHtml (value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

export function setupCsp (nonce) {
  return `default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; ` +
    "base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
}

export function setupPage ({ state, nonce }) {
  const copy = (label, value) => `<button type="button" class="copy" data-copy="${escapeHtml(value)}">${escapeHtml(label)}</button>`
  const connected = state.connected
  const pending = state.pending

  // A code the human can compare is exactly six digits. Anything else is shown
  // as inert text rather than as a row whose "allow" would mean "approve
  // whatever is pending".
  const requests = pending.map(entry => `<li><strong>验证码 ${escapeHtml(/^\d{6}$/.test(entry.code) ? entry.code : '——————')}</strong>
    <form method="post" action="/setup/pair"><input type="hidden" name="key" value="">
    <input type="hidden" name="id" value="${escapeHtml(entry.id)}">
    <button name="action" value="allow" disabled>允许</button>
    <button name="action" value="deny" disabled>拒绝</button></form></li>`).join('')

  const install = `<div class="step"><span class="number">1</span><div>
    <h2>加载浏览器扩展</h2>
    <p>扩展管理页不能被网页直接打开。请按下面的顺序操作，两个复制按钮共用剪贴板，先复制地址、后复制目录，中间别在别处复制别的路径。</p>
    <ol class="steps">
      <li><strong>先复制管理页地址。</strong>Chrome 用 <code>chrome://extensions</code>，Edge 用 <code>edge://extensions</code>。
        <div class="actions">${copy('复制 Chrome 管理页地址', 'chrome://extensions')}${copy('复制 Edge 管理页地址', 'edge://extensions')}</div></li>
      <li>粘到地址栏，在<strong>新标签页</strong>打开扩展管理页。原标签页先留着，后面要用。</li>
      <li><strong>再回到本页复制扩展目录</strong>——它会覆盖剪贴板里刚才的地址，所以务必先完成上一步。
        <div class="path"><code>${escapeHtml(state.extensionPath)}</code>${copy('复制扩展目录路径', state.extensionPath)}</div>
        <p class="hint">选择器里只会列出子目录，不显示目录中的文件。这个目录里即使有 manifest.json，打开时也可能看起来是空的——这是正常的，直接选中整个文件夹即可，不必进入其中。</p></li>
      <li>回到扩展管理页，开启开发者模式（Edge 称为开发人员模式）。</li>
      <li>点「加载未打包的扩展程序」；Edge 里同一项写作「加载解压缩的扩展」。</li>
      <li>在选择窗口底部的文件夹栏里粘贴刚复制的目录路径，点「选择文件夹」。</li>
      <li>如果只是进入了这个目录、并没有装上，再点一次「选择文件夹」。</li>
    </ol>
    <p class="hint">装好后扩展列表里会出现「DSH Computer Use Browser」，确认它处于启用状态，再继续下一步。已安装可直接进行下一步。</p>
  </div></div>`

  const pairing = `<section class="card step"><span class="number">2</span><div>
    <h2>核对验证码，确认连接</h2>
    <p>扩展弹窗会显示一个 6 位验证码；点开扩展图标即可看到。与下面某一行一致时点击「允许」。每个验证码只属于一个请求。</p>
    ${requests ? `<ul class="requests">${requests}</ul>`
      : '<div class="waiting"><span class="dot"></span>正在等待扩展发来请求…</div><p class="hint">加载扩展后会自动出现，无需手动输入验证码。</p>'}
  </div></section>`

  const success = `<section class="success"><h2>连接已就绪</h2>
    <p>桥接端口 ${state.port}</p>
    <p>回到 DSH 用 <kbd>@</kbd> 选择要操作的标签页。只有在对话里被引用的页面才会被操作，登录状态一直留在你的浏览器里。</p>
    <p class="hint">要再连一个浏览器，重复上面两步即可；多个浏览器配置可以同时在线。</p></section>`

  const help = `<details class="help"><summary>连接帮助与本地 HTML</summary>
    <p>如果扩展显示 OFF，打开扩展弹窗确认「连接 DSH」是打开的，并在「连接设置」里把端口设为 <code>${state.port}</code>。</p>
    <p>本地 HTML：在扩展详情里开启「允许访问文件网址」，之后已打开的 .html 标签页就会出现在列表里。${state.allowFile ? '' : '当前插件设置未允许本地文件页面，开启后才会列出。'}</p>
    <p>扩展只连接本机 ${state.port}，不读取也不导出 Cookie；没有给模型的自由 CDP / 脚本执行接口，也没有常驻调试端口。</p>
    <p>浏览器内部页面（chrome://、edge://、扩展页）和扩展商店既不会列出，也不会被操作。</p>
  </details>`

  const body = `<main><header>
      <div class="mark" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a16 16 0 0 1 0 18 16 16 0 0 1 0-18"/></svg></div>
      <div><h1>连接你的浏览器</h1><p class="product">DSH 电脑操控 · 浏览器连接（本机）</p></div>
      <span role="status" class="badge ${connected ? 'online' : ''}">${connected ? '已连接' : pending.length ? '待确认' : '等待连接'}</span>
    </header>
    <p class="intro">让对话接着你已有的标签页工作：保留登录态，用 <kbd>@</kbd> 选择页面。扩展只连接本机 ${state.port}，与你已装的其他浏览器插件互不干扰。</p>
    ${connected ? success : ''}
    ${connected ? `<details><summary>再连接一个浏览器</summary>${install}</details>`
      : `<section class="card">${pending.length ? `<details><summary>扩展已发来请求 · 查看安装步骤</summary>${install}</details>` : install}</section>`}
    ${!connected || requests ? pairing : ''}
    ${help}
    <p id="approval-status" role="status">批准连接前，请从 DSH 的浏览器设置打开本页。</p>
    <footer><span>DSH 电脑操控 · 本机连接</span><a href="/setup">刷新状态</a></footer></main>`

  const script = `
    ${approvalScript('setup', 'Open this page from the DSH browser settings to confirm the connection.')}
    approvalReady.then(key => {
      for (const form of document.querySelectorAll('form')) {
        form.elements.key.value = key;
        for (const button of form.querySelectorAll('button')) button.disabled = false;
      }
      document.querySelector('#approval-status').textContent = 'DSH 已打开本次确认窗口，请核对扩展弹窗里的验证码';
    }).catch(error => { document.querySelector('#approval-status').textContent = error.message; });
    for (const button of document.querySelectorAll('.copy')) button.addEventListener('click', async () => {
      const value = button.dataset.copy;
      try { await navigator.clipboard.writeText(value); } catch {
        const field = document.createElement('textarea');
        field.value = value;
        document.body.append(field);
        field.select();
        document.execCommand('copy');
        field.remove();
      }
      const label = button.textContent;
      button.textContent = '已复制';
      setTimeout(() => { button.textContent = label; }, 1500);
    });`

  // Poll only while nothing is pending: a meta refresh would fight the approve
  // buttons the moment the invitation script enables them.
  const refresh = pending.length || connected ? '' : '<meta http-equiv="refresh" content="3">'

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}
<title>DSH 电脑操控 · 浏览器连接</title><style>
:root{color-scheme:light dark;--ink:#242424;--muted:#666;--ground:#fafafa;--surface:#fff;--soft:#f3f3f3;--line:#e2e2e2;--control:#ccc;--focus:#0066cc;--positive:#287447}
*{box-sizing:border-box}body{margin:0;padding:44px 22px;font:14px/1.7 "Segoe UI","Microsoft YaHei UI","Microsoft YaHei","Noto Sans CJK SC",sans-serif;color:var(--ink);background:var(--ground)}
main{max-width:760px;margin:auto}header{display:flex;align-items:center;gap:14px}.mark{display:grid;place-items:center;flex:none;color:var(--ink)}
.product{color:var(--muted);font-size:12px;margin:4px 0 0}h1{font-size:25px;line-height:1.3;letter-spacing:-.5px;margin:0;font-weight:600}
h2{font-size:16px;margin:0 0 6px;font-weight:600}p{margin:6px 0 12px}.intro{margin:22px 0;color:var(--muted);max-width:65ch}
.badge{margin-left:auto;white-space:nowrap;border:1px solid var(--line);padding:3px 10px;border-radius:20px;font-size:12px;color:var(--muted)}.online{color:var(--positive)}
.card,.success{padding:22px;margin:16px 0;background:var(--surface);border:1px solid var(--line);border-radius:12px}.success h2{color:var(--positive)}
.step{display:flex;gap:16px}.step>div{min-width:0;flex:1}.number{flex-shrink:0;width:26px;height:26px;background:var(--soft);color:var(--muted);border-radius:6px;text-align:center;font-weight:500;font-variant-numeric:tabular-nums}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0}.path{display:flex;align-items:center;gap:12px;padding:12px;background:var(--soft);border-radius:6px}
.path code{flex:1;min-width:0;overflow-wrap:anywhere;font:12px/1.6 ui-monospace,monospace}
button{border:1px solid var(--control);background:var(--surface);color:var(--ink);padding:8px 12px;min-height:36px;border-radius:6px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
button:hover:not(:disabled){background:var(--soft)}button:disabled{opacity:.5;cursor:default}
button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--focus);outline-offset:3px}
.hint{color:var(--muted);font-size:12px;margin-top:10px}ul{padding:0;list-style:none;margin:12px 0}
.steps{padding-left:20px;margin:12px 0}.steps li{margin:6px 0}
.steps .actions{margin:8px 0 2px}.steps .path{margin:8px 0 2px}.steps .hint{margin-top:6px}
.requests li{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:12px;border:1px solid var(--line);border-radius:8px;margin-bottom:8px}
.requests form{display:flex;gap:8px;margin-left:auto}.waiting{display:flex;align-items:center;gap:8px;color:var(--muted);padding:14px 0}
.dot{width:8px;height:8px;border-radius:50%;background:var(--muted);animation:pulse 1.4s ease-in-out infinite}
@keyframes pulse{50%{opacity:.25}}@media(prefers-reduced-motion:reduce){.dot{animation:none}}
.help{margin:18px 0;color:var(--muted)}.help code{font-size:12px;overflow-wrap:anywhere}.help p{font-size:12px}
kbd{font:12px/1 ui-monospace,monospace;border:1px solid var(--line);border-radius:4px;padding:2px 5px;background:var(--soft)}
footer{display:flex;justify-content:space-between;gap:12px;margin-top:26px;padding-top:14px;border-top:1px solid var(--line);font-size:12px;color:var(--muted)}
a{color:var(--ink);text-underline-offset:3px}#approval-status{font-size:12px;color:var(--muted)}
@media(prefers-color-scheme:dark){:root{--ink:#eee;--muted:#b5b5b5;--ground:#1b1b1b;--surface:#232323;--soft:#2c2c2c;--line:#3a3a3a;--control:#6d6d6d;--focus:#82b5ff;--positive:#5fbf8a}}
</style><body>${body}<script nonce="${nonce}">${script}</script></body></html>`
}
