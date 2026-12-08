/*
 * 扫二维码后手机浏览器打开的那个落地页（`GET /pair#配对码`）。
 *
 * 为什么需要它：二维码以前直接编码 `fmp://host:port/code`，用配套 App 自带的扫码器扫能配对，
 * 但用系统相机 / 微信 / 支付宝扫，得到的只是一段没人认得的文本——用户看不出下一步该做什么。
 * 改成 http 地址后，任何扫码器都能打开一个页面：
 *
 *   1. 页面立刻尝试 `fmp://host:port/code` 把配套 App 拉起来（不用用户点）；
 *   2. 页面没被切走（visibilityState 还是 visible）就说明 App 没装，直接给出
 *      按手机系统选好的最新版下载按钮，以及配对码 / 地址，方便手动连接；
 *   3. 手机浏览器还要能直接下 App，所以下载地址由 `/api/app-download` 现查（见 app-links.cjs）。
 *
 * 安全：配对码只在 URL 的 #片段里（不会发给服务端，也不进日志）；页面里的字符串全部来自
 * 服务端静态模板，code / host 都是页面脚本从 location 上取的、只用于拼 `fmp://`，
 * 不做任何 innerHTML 注入。
 */

'use strict';

const STRINGS = {
  zh: {
    title: 'Folia 遥控 · 配对',
    brand: 'Folia 遥控',
    opening: '正在打开「Folia 遥控」App…',
    openingHint: '如果手机上装了配套 App，它会自己跳出来并完成配对。',
    installTitle: '没有自动打开「Folia 遥控」？',
    // 不能硬说「没装」：Chrome 不允许页面在没有用户操作时跳转自定义 scheme，
    // 装了 App 也可能拉不起来。所以把两种情况都写出来，并指向下面那个按钮。
    installHint: '可能是没装，也可能是浏览器拦住了自动跳转。装好后点下面的按钮再试一次。',
    downloadLabel: '下载配套 App（最新版）',
    android: 'Android 版',
    ios: 'iPhone / iPad 版',
    yourDevice: '你的手机',
    retry: '已装好？再试一次打开 App',
    manualTitle: '也可以手动连接',
    manualHint: '在 App 的「手动输入」里填这三项：',
    codeLabel: '配对码',
    addressLabel: '地址',
    noCode: '这张链接里没有配对码——请重新扫电脑上那张二维码。',
    expired: '配对码 90 秒内有效。过期了回电脑端面板点「添加配对设备」换一张，再扫一次。',
    netFail: '取下载地址失败，可以到 GitHub 的 Releases 页面自己挑：',
    fallbackLink: '打开 Releases 页面',
    copyHint: '',
  },
  en: {
    title: 'Folia Remote · Pair',
    brand: 'Folia Remote',
    opening: 'Opening the Folia Remote app…',
    openingHint: 'If the app is installed it opens by itself and pairs right away.',
    installTitle: 'The app did not open by itself?',
    installHint: 'It may not be installed, or the browser blocked the jump. After installing, press the button below to try again.',
    downloadLabel: 'Download the app (latest)',
    android: 'Android',
    ios: 'iPhone / iPad',
    yourDevice: 'your phone',
    retry: 'Already installed? Try opening the app again',
    manualTitle: 'Or connect manually',
    manualHint: 'Enter these three in the app’s manual tab:',
    codeLabel: 'Pairing code',
    addressLabel: 'Address',
    noCode: 'This link has no pairing code — scan the QR code on the PC again.',
    expired: 'The code is valid for 90 seconds. If it expired, press “Add device” on the PC for a new one.',
    netFail: 'Could not fetch the download links. Pick one on the GitHub Releases page:',
    fallbackLink: 'Open the Releases page',
    copyHint: '',
  },
};

const escapeHtml = (text) => String(text)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/**
 * 生成落地页 HTML。
 * @param {object} [options]
 * @param {'zh'|'en'} [options.lang] 由 Accept-Language 猜出来
 */
const pairPageHtml = ({ lang = 'zh' } = {}) => {
  const s = STRINGS[lang === 'en' ? 'en' : 'zh'];
  return `<!doctype html>
<html lang="${lang === 'en' ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0B1220">
<meta name="robots" content="noindex">
<title>${escapeHtml(s.title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; padding: 28px 20px 40px;
    background: linear-gradient(180deg, #0B1220 0%, #0E1526 100%);
    color: #FFFFFF; font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    -webkit-text-size-adjust: 100%;
  }
  .wrap { max-width: 460px; margin: 0 auto; }
  .brand { font-size: 13px; letter-spacing: .08em; text-transform: uppercase; color: #7EE2A8; opacity: .85; }
  h1 { font-size: 22px; line-height: 1.3; margin: 6px 0 0; font-weight: 650; }
  .status { margin-top: 12px; font-size: 14px; color: #FFFFFF; opacity: .9; display: flex; align-items: center; gap: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #7EE2A8; animation: pulse 1.2s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: .35; transform: scale(.85); } 50% { opacity: 1; transform: scale(1); } }
  .hint { margin-top: 4px; font-size: 12.5px; color: #FFFFFF; opacity: .5; }
  .card { margin-top: 18px; padding: 16px; border-radius: 16px; background: rgba(255,255,255,.055); }
  .card h2 { font-size: 16px; margin: 0 0 4px; font-weight: 600; }
  .hidden { display: none !important; }
  .dl-label { margin-top: 14px; font-size: 12px; letter-spacing: .04em; opacity: .55; }
  .buttons { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
  a.btn, button.btn {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 12px 14px; border-radius: 12px; text-decoration: none;
    background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.12);
    color: #FFFFFF; font: inherit; font-size: 14px; cursor: pointer; -webkit-appearance: none;
  }
  a.btn.primary, button.btn.primary {
    background: rgba(126,226,168,.16); border-color: rgba(126,226,168,.55); color: #DFF8E9;
  }
  .btn .tag { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: rgba(126,226,168,.2); color: #BFF3D6; }
  .btn .ver { font-size: 11.5px; opacity: .5; }
  .pair { display: flex; gap: 18px; margin-top: 8px; flex-wrap: wrap; }
  .pair .k { font-size: 11px; letter-spacing: .06em; opacity: .45; }
  .pair .v { font-size: 15px; font-variant-numeric: tabular-nums; word-break: break-all; }
  .code { font-size: 24px; letter-spacing: .22em; font-weight: 700; }
  .foot { margin-top: 22px; font-size: 12px; line-height: 1.6; opacity: .42; }
  .sep { margin: 14px 0 0; border: 0; border-top: 1px solid rgba(255,255,255,.08); }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand">Folia</div>
  <h1>${escapeHtml(s.brand)}</h1>
  <div class="status" id="status"><span class="dot"></span><span id="statusText">${escapeHtml(s.opening)}</span></div>
  <div class="hint" id="statusHint">${escapeHtml(s.openingHint)}</div>

  <div class="card hidden" id="install">
    <h2>${escapeHtml(s.installTitle)}</h2>
    <div class="hint" style="opacity:.6">${escapeHtml(s.installHint)}</div>
    <div class="dl-label">${escapeHtml(s.downloadLabel)}</div>
    <div class="buttons" id="buttons"></div>
    <div class="buttons" style="margin-top:10px">
      <button class="btn" id="retry" type="button">${escapeHtml(s.retry)}</button>
    </div>
    <hr class="sep">
    <h2 style="margin-top:12px">${escapeHtml(s.manualTitle)}</h2>
    <div class="hint" style="opacity:.55">${escapeHtml(s.manualHint)}</div>
    <div class="pair">
      <div><div class="k">${escapeHtml(s.codeLabel)}</div><div class="v code" id="codeText">------</div></div>
      <div><div class="k">${escapeHtml(s.addressLabel)}</div><div class="v" id="addrText">—</div></div>
    </div>
  </div>

  <div class="foot" id="foot">${escapeHtml(s.expired)}</div>
</div>
<script>
(function () {
  var S = ${JSON.stringify({ android: s.android, ios: s.ios, yourDevice: s.yourDevice, netFail: s.netFail, fallbackLink: s.fallbackLink, noCode: s.noCode })};
  var host = location.host;
  var code = '';
  var fromHash = /^#(\\d{6})$/.exec(location.hash || '');
  if (fromHash) {
    code = fromHash[1];
  } else {
    var query = new URLSearchParams(location.search || '');
    var raw = query.get('c') || query.get('code') || '';
    if (/^\\d{6}$/.test(raw)) code = raw;
  }

  var statusText = document.getElementById('statusText');
  var statusHint = document.getElementById('statusHint');
  var install = document.getElementById('install');
  var codeText = document.getElementById('codeText');
  var addrText = document.getElementById('addrText');
  var foot = document.getElementById('foot');
  var buttons = document.getElementById('buttons');
  var launched = false;

  document.getElementById('addrText').textContent = host;
  document.getElementById('codeText').textContent = code || '------';

  if (!code) {
    // 没配对码（比如有人手打 /pair 进来）：不能拉起 App 配对，直接把下载卡片给出来。
    statusText.textContent = S.noCode;
    statusHint.classList.add('hidden');
    install.classList.remove('hidden');
  }

  function markLaunched() {
    if (launched) return;
    launched = true;
    statusText.textContent = ${JSON.stringify(s.opening)};
    install.classList.add('hidden');
  }

  // 页面被切走（App 被拉起）就不再提示安装。iOS 的 App 切换、安卓的 Intent 都会触发。
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') markLaunched();
  });
  window.addEventListener('pagehide', markLaunched);

  function scheme() {
    return 'fmp://' + host + '/' + code;
  }

  function openApp(direct) {
    if (!code) return;
    if (direct) {
      location.href = scheme();
      return;
    }
    // 用隐藏 iframe 先试一次：Safari 对「页面加载时直接跳自定义 scheme」会弹一个
    // 「Safari 无法打开该页面」的系统提示，iframe 里不会弹，只是安静地失败。
    var frame = document.createElement('iframe');
    frame.style.cssText = 'display:none;width:0;height:0;border:0';
    frame.src = scheme();
    document.body.appendChild(frame);
    setTimeout(function () { try { frame.parentNode.removeChild(frame); } catch (e) {} }, 2500);
  }

  // 自动尝试一次；1.5 秒后还停在这个页面上，就当作没装，直接把安装卡片摆出来。
  if (code) {
    openApp(false);
    setTimeout(function () {
      if (!launched && document.visibilityState !== 'hidden') {
        install.classList.remove('hidden');
        // 标题在卡片里，顶上的状态行整行收掉，否则只剩一个孤零零的绿点。
        document.getElementById('status').classList.add('hidden');
        statusHint.classList.add('hidden');
      }
    }, 1500);
  }

  document.getElementById('retry').addEventListener('click', function () {
    // 这一次用直接跳转：用户在卡片里主动点了，系统提示可以接受。
    openApp(true);
  });

  // 下载地址：模组现查 GitHub（/api/app-download）；查不到就退回 Releases 页面。
  var ua = navigator.userAgent || '';
  var isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var isAndroid = /Android/i.test(ua);

  function linkEl(label, url, version, primary) {
    var a = document.createElement('a');
    a.className = 'btn' + (primary ? ' primary' : '');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    var left = document.createElement('span');
    left.textContent = label + (primary ? ' · ' + S.yourDevice : '');
    a.appendChild(left);
    var ver = document.createElement('span');
    ver.className = 'ver';
    ver.textContent = version ? 'v' + version : '';
    a.appendChild(ver);
    return a;
  }

  function render(data) {
    buttons.textContent = '';
    var androidUrl = (data && data.android && data.android.url) || 'https://github.com/minecraftmc22/folia-remote/releases/latest';
    var iosUrl = (data && data.ios && data.ios.url) || 'https://github.com/minecraftmc22/folia-remote/releases?q=ios-';
    var androidVer = (data && data.android && data.android.version) || '';
    var iosVer = (data && data.ios && data.ios.version) || '';
    // 认得出的系统排前面并加重；认不出就两个平铺（用户自己选）。
    var order = isIOS ? 'ios' : (isAndroid ? 'android' : 'both');
    if (order !== 'ios') buttons.appendChild(linkEl(S.android, androidUrl, androidVer, order === 'android'));
    if (order !== 'android') buttons.appendChild(linkEl(S.ios, iosUrl, iosVer, order === 'ios'));
  }

  var initial = { android: null, ios: null };
  render(initial);
  fetch('/api/app-download', { cache: 'no-store' })
    .then(function (response) { return response.ok ? response.json() : null; })
    .then(function (data) { if (data) render(data); })
    .catch(function () { /* 已经渲染过兜底链接了 */ });
})();
</script>
</body>
</html>`;
};

module.exports = { pairPageHtml };
