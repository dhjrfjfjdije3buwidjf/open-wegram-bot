/**
 * Open Wegram Bot - 黑名单管理面板
 * 通过 SECRET_TOKEN 鉴权的轻量 Web 面板。
 */

export function renderAdminPage(prefix) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>黑名单管理 - Open Wegram Bot</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 24px; background: #f5f6f8; color: #1f2328; }
  .wrap { max-width: 720px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 16px; }
  .card { background: #fff; border-radius: 10px; padding: 18px; box-shadow: 0 1px 3px rgba(0,0,0,.08); margin-bottom: 16px; }
  .row { display: flex; gap: 8px; }
  input { flex: 1; padding: 10px 12px; border: 1px solid #d0d7de; border-radius: 6px; font-size: 14px; }
  button { padding: 10px 14px; border: 0; border-radius: 6px; background: #1f883d; color: #fff; font-size: 14px; cursor: pointer; }
  button.danger { background: #cf222e; padding: 6px 10px; font-size: 13px; }
  button:disabled { opacity: .5; cursor: not-allowed; }
  ul { list-style: none; padding: 0; margin: 0; }
  li { display: flex; align-items: center; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid #eaeef2; font-family: ui-monospace, monospace; }
  li:last-child { border-bottom: 0; }
  .tag { font-family: sans-serif; font-size: 12px; color: #57606a; margin-left: 8px; }
  .muted { color: #57606a; font-size: 13px; }
  .msg { margin-top: 10px; font-size: 13px; min-height: 18px; }
  .err { color: #cf222e; }
  .ok { color: #1f883d; }
</style>
</head>
<body>
<div class="wrap" data-prefix="${prefix}">
  <h1>🛡️ 黑名单管理</h1>

  <div class="card">
    <div class="row">
      <input id="uid" placeholder="输入要封禁的 Telegram UID，例如 123456789" autocomplete="off">
      <button id="addBtn">封禁</button>
    </div>
    <div id="msg" class="msg"></div>
  </div>

  <div class="card">
    <h2 style="font-size:16px;margin:0 0 10px">动态黑名单</h2>
    <div id="dynamic" class="muted">加载中...</div>
  </div>

  <div class="card">
    <h2 style="font-size:16px;margin:0 0 10px">静态黑名单（环境变量 BLACKLIST）</h2>
    <div id="static" class="muted">加载中...</div>
  </div>
</div>

<script>
(function () {
  var prefix = document.querySelector('.wrap').dataset.prefix;
  var params = new URLSearchParams(location.search);
  var token = params.get('token') || '';
  var base = '/' + prefix + '/admin/api';

  function api(path, options) {
    var url = base + path + '?token=' + encodeURIComponent(token);
    return fetch(url, Object.assign({ headers: { 'Content-Type': 'application/json' } }, options || {}))
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error(data.message || ('请求失败: ' + res.status));
          return data;
        });
      });
  }

  function setMsg(text, cls) {
    var el = document.getElementById('msg');
    el.textContent = text;
    el.className = 'msg ' + (cls || '');
  }

  function renderList(id, list, removable) {
    var container = document.getElementById(id);
    container.className = '';
    if (!list || !list.length) {
      container.innerHTML = '<div class="muted">暂无</div>';
      return;
    }
    var ul = document.createElement('ul');
    list.forEach(function (uid) {
      var li = document.createElement('li');
      var span = document.createElement('span');
      span.textContent = uid;
      li.appendChild(span);
      if (removable) {
        var btn = document.createElement('button');
        btn.className = 'danger';
        btn.textContent = '解除';
        btn.addEventListener('click', function () {
          btn.disabled = true;
          api('/unblock', { method: 'POST', body: JSON.stringify({ uid: uid }) })
            .then(function () { setMsg('已解除封禁: ' + uid, 'ok'); return refresh(); })
            .catch(function (err) { btn.disabled = false; setMsg(err.message, 'err'); });
        });
        li.appendChild(btn);
      } else {
        var tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = '环境变量';
        li.appendChild(tag);
      }
      ul.appendChild(li);
    });
    container.innerHTML = '';
    container.appendChild(ul);
  }

  function refresh() {
    return api('/list').then(function (data) {
      renderList('dynamic', data.dynamic, true);
      renderList('static', data.static, false);
    }).catch(function (err) {
      setMsg(err.message, 'err');
      document.getElementById('dynamic').textContent = '加载失败';
      document.getElementById('static').textContent = '加载失败';
    });
  }

  document.getElementById('addBtn').addEventListener('click', function () {
    var input = document.getElementById('uid');
    var uid = input.value.trim();
    if (!uid) { setMsg('请输入 UID', 'err'); return; }
    api('/block', { method: 'POST', body: JSON.stringify({ uid: uid }) })
      .then(function () {
        input.value = '';
        setMsg('已封禁: ' + uid, 'ok');
        return refresh();
      })
      .catch(function (err) { setMsg(err.message, 'err'); });
  });

  document.getElementById('uid').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') document.getElementById('addBtn').click();
  });

  refresh();
})();
</script>
</body>
</html>`;
}
