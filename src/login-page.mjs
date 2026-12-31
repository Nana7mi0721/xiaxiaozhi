const BASE_STYLES = `
    :root {
      color-scheme: light;
      --blue: #1677ff;
      --teal: #00a6a6;
      --ink: #142033;
      --muted: #5f6f86;
      --line: #dbe6f3;
      --error: #c62828;
      --ok: #0b7a55;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
      color: var(--ink);
      background:
        radial-gradient(circle at 12% 10%, rgba(22, 119, 255, .18), transparent 34%),
        radial-gradient(circle at 88% 90%, rgba(0, 166, 166, .18), transparent 36%),
        linear-gradient(145deg, #f4f9ff 0%, #fbfdff 48%, #f1fbfa 100%);
    }
    .card {
      width: min(440px, 100%);
      background: rgba(255, 255, 255, .94);
      border: 1px solid rgba(255, 255, 255, .9);
      border-radius: 24px;
      box-shadow: 0 24px 64px rgba(25, 68, 122, .16), 0 2px 10px rgba(25, 68, 122, .06);
      overflow: hidden;
    }
    .hero {
      padding: 28px 28px 22px;
      background: linear-gradient(120deg, rgba(22, 119, 255, .1), rgba(0, 166, 166, .1));
      border-bottom: 1px solid var(--line);
      display: flex;
      align-items: center;
      gap: 14px;
    }
    .mark {
      width: 48px;
      height: 48px;
      flex: 0 0 auto;
      border-radius: 14px;
      box-shadow: 0 8px 20px rgba(22, 119, 255, .25);
    }
    .hero h1 {
      margin: 0;
      font-size: 20px;
      line-height: 1.25;
      letter-spacing: .2px;
    }
    .hero p {
      margin: 5px 0 0;
      color: var(--muted);
      font-size: 13px;
      line-height: 1.5;
    }
    .body { padding: 22px 28px 26px; }
    .tabs {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-bottom: 20px;
      padding: 4px;
      background: #f1f6fd;
      border-radius: 12px;
    }
    .tab {
      height: 38px;
      border: 0;
      border-radius: 9px;
      background: transparent;
      color: var(--muted);
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      font-family: inherit;
    }
    .tab.active {
      background: #fff;
      color: #145cbd;
      box-shadow: 0 2px 8px rgba(25, 68, 122, .1);
    }
    .lead {
      margin: 0 0 16px;
      color: #30415a;
      font-size: 14px;
      line-height: 1.75;
    }
    .tenant {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 16px;
      padding: 12px 14px;
      border-radius: 12px;
      background: linear-gradient(120deg, #f2f8ff, #eefbfa);
      border: 1px solid #deedfb;
      font-size: 14px;
      font-weight: 700;
      color: #164a8a;
    }
    .tenant .badge {
      display: inline-grid;
      place-items: center;
      width: 34px;
      height: 34px;
      border-radius: 10px;
      color: #fff;
      font-size: 12px;
      background: linear-gradient(135deg, var(--blue), var(--teal));
    }
    .field { margin-bottom: 16px; }
    label {
      display: block;
      margin-bottom: 7px;
      font-size: 13px;
      font-weight: 600;
      color: #30415a;
    }
    .row { display: flex; gap: 10px; }
    input {
      width: 100%;
      height: 44px;
      padding: 0 13px;
      border: 1px solid var(--line);
      border-radius: 11px;
      font-size: 15px;
      color: var(--ink);
      background: #fff;
      outline: none;
      transition: border-color .16s, box-shadow .16s;
    }
    input:focus {
      border-color: var(--blue);
      box-shadow: 0 0 0 3px rgba(22, 119, 255, .13);
    }
    input:disabled { background: #f5f8fc; color: #7b889a; }
    button {
      height: 44px;
      border: 0;
      border-radius: 11px;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      transition: transform .12s, opacity .16s, box-shadow .16s;
      font-family: inherit;
    }
    button:active:not(:disabled) { transform: translateY(1px); }
    button:disabled { opacity: .56; cursor: not-allowed; }
    .send {
      flex: 0 0 124px;
      padding: 0 10px;
      color: #145cbd;
      background: #eaf3ff;
      border: 1px solid #cfe2ff;
    }
    .count {
      display: block;
      margin-top: 5px;
      min-height: 16px;
      color: var(--muted);
      font-size: 12px;
    }
    .submit {
      width: 100%;
      margin-top: 4px;
      color: #fff;
      background: linear-gradient(120deg, var(--blue), var(--teal));
      box-shadow: 0 10px 22px rgba(22, 119, 255, .22);
    }
    .message {
      min-height: 22px;
      margin: 14px 0 0;
      font-size: 13px;
      line-height: 1.55;
      color: var(--muted);
    }
    .message.error { color: var(--error); }
    .message.ok { color: var(--ok); }
    .note {
      margin: 16px 0 0;
      padding: 12px 14px;
      border-radius: 12px;
      background: #f5f9ff;
      border: 1px solid #e1edfb;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.65;
    }
    .done {
      text-align: center;
      padding: 10px 0 4px;
    }
    .done.compact { padding-bottom: 18px; }
    .check {
      width: 62px;
      height: 62px;
      margin: 0 auto 16px;
      border-radius: 50%;
      display: grid;
      place-items: center;
      background: linear-gradient(135deg, #e9f9f3, #dff3ff);
      color: var(--ok);
      font-size: 32px;
      font-weight: 700;
    }
    .check.error {
      color: var(--error);
      background: #fff1f1;
    }
    .done h2 { margin: 0 0 8px; font-size: 20px; }
    .done p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.7; }
    .done strong { color: var(--ink); }
    .more { margin-top: 18px; }
    .more a { color: #145cbd; }
    .footer {
      padding: 13px 20px;
      text-align: center;
      color: #7d8da3;
      font-size: 12px;
      background: #f8fbff;
      border-top: 1px solid var(--line);
    }
    [hidden] { display: none !important; }
`;

const MARK_SVG = `
      <svg class="mark" viewBox="0 0 64 64" aria-hidden="true">
        <defs>
          <linearGradient id="mark-g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#5B8CFF"/>
            <stop offset="1" stop-color="#1677FF"/>
          </linearGradient>
        </defs>
        <circle cx="32" cy="32" r="30" fill="url(#mark-g)"/>
        <circle cx="32" cy="26" r="13" fill="#fff"/>
        <path d="M14 51c2-10 9-15 18-15s16 5 18 15" fill="#fff"/>
        <circle cx="27" cy="25" r="2.6" fill="#1677FF"/>
        <circle cx="37" cy="25" r="2.6" fill="#1677FF"/>
      </svg>`;

function replacePlaceholders(template, replacements) {
  return template.replace(/__[A-Z0-9_]+__/g, (placeholder) =>
    Object.prototype.hasOwnProperty.call(replacements, placeholder)
      ? String(replacements[placeholder] ?? "")
      : placeholder,
  );
}

function shell({ title, body, script = "" }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style nonce="__NONCE__">${BASE_STYLES}</style>
</head>
<body>
  <main class="card">
    <header class="hero">
      ${MARK_SVG}
      <div>
        <h1>厦小智 × Magpie</h1>
        <p>厦门大学企业用户可直接网页登录，无需安装或启动客户端</p>
      </div>
    </header>
    <section class="body">
${body}
    </section>
    <footer class="footer">此页面仅在本机 127.0.0.1 上运行</footer>
  </main>
${script ? `  <script nonce="__NONCE__">${script}</script>` : ""}
</body>
</html>`;
}

export function renderLoginPage({ nonce, state }) {
  const body = `
      <div class="tabs" role="tablist">
        <button id="tab-enterprise" class="tab active" type="button">厦大企业登录</button>
        <button id="tab-sms" class="tab" type="button">短信验证码</button>
      </div>
      <div id="enterprise-view">
        <p class="lead">面向厦门大学企业用户，通过学校统一身份认证登录厦小智。登录成功后会自动返回 Magpie，全程无需安装或启动厦小智客户端。</p>
        <div class="tenant"><span class="badge">厦大</span><span>厦门大学企业账号</span></div>
        <button id="enterprise-start" class="submit" type="button">前往厦门大学统一身份认证</button>
        <p id="enterprise-message" class="message" role="status" aria-live="polite"></p>
        <p class="note">首次使用会创建厦小智账号或绑定手机号。登录凭据只保存在本机 Magpie 中，不会发送到第三方。</p>
      </div>
      <div id="form-view" hidden>
        <div class="field">
          <label for="phone">手机号</label>
          <input id="phone" type="tel" inputmode="numeric" autocomplete="tel" maxlength="11" placeholder="请输入 11 位手机号">
        </div>
        <div class="field">
          <label for="code">短信验证码</label>
          <div class="row">
            <input id="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="请输入 6 位验证码">
            <button id="send" class="send" type="button">获取验证码</button>
          </div>
          <span id="count" class="count"></span>
        </div>
        <button id="submit" class="submit" type="button">登录并返回 Magpie</button>
        <p id="message" class="message" role="status" aria-live="polite"></p>
        <p class="note">登录凭据只保存在本机 Magpie 中，不会发送到第三方。</p>
      </div>
      <div id="done-view" class="done" hidden>
        <div class="check">✓</div>
        <h2>登录成功</h2>
        <p>已登录账号：<strong id="done-name">厦小智账号</strong></p>
        <p>请关闭此页面并返回 Magpie。</p>
      </div>`;
  const script = `
    (function () {
      var STATE = "__STATE__";
      var tabs = {
        enterprise: document.getElementById("tab-enterprise"),
        sms: document.getElementById("tab-sms")
      };
      var views = {
        enterprise: document.getElementById("enterprise-view"),
        sms: document.getElementById("form-view")
      };
      var phoneInput = document.getElementById("phone");
      var codeInput = document.getElementById("code");
      var sendButton = document.getElementById("send");
      var submitButton = document.getElementById("submit");
      var message = document.getElementById("message");
      var count = document.getElementById("count");
      var enterpriseButton = document.getElementById("enterprise-start");
      var enterpriseMessage = document.getElementById("enterprise-message");

      function setMessage(element, text, kind) {
        element.textContent = text || "";
        element.className = "message" + (kind ? " " + kind : "");
      }
      function post(path, payload) {
        return fetch(path, {
          method: "POST",
          cache: "no-store",
          credentials: "omit",
          headers: {
            "Content-Type": "application/json",
            "X-Login-State": STATE
          },
          body: JSON.stringify(payload || {})
        }).then(function (response) {
          return response.json().catch(function () {
            return { ok: false, error: "服务返回异常，请稍后重试。" };
          }).then(function (data) {
            if (!response.ok || data.ok === false) {
              throw new Error(data.error || "请求失败，请稍后重试。");
            }
            return data;
          });
        });
      }
      function startCountdown() {
        var seconds = 60;
        sendButton.disabled = true;
        count.textContent = "已发送（" + seconds + " 秒）";
        var timer = window.setInterval(function () {
          seconds -= 1;
          if (seconds <= 0) {
            window.clearInterval(timer);
            sendButton.disabled = false;
            count.textContent = "";
          } else {
            count.textContent = "已发送（" + seconds + " 秒）";
          }
        }, 1000);
      }
      function selectTab(name) {
        var enterprise = name === "enterprise";
        tabs.enterprise.classList.toggle("active", enterprise);
        tabs.sms.classList.toggle("active", !enterprise);
        views.enterprise.hidden = !enterprise;
        views.sms.hidden = enterprise;
      }

      tabs.enterprise.addEventListener("click", function () { selectTab("enterprise"); });
      tabs.sms.addEventListener("click", function () { selectTab("sms"); });

      enterpriseButton.addEventListener("click", function () {
        enterpriseButton.disabled = true;
        setMessage(enterpriseMessage, "正在创建企业登录…", "");
        post("/api/enterprise/start", {}).then(function (data) {
          if (!data.authorizeUrl) throw new Error("企业登录地址无效，请稍后重试。");
          window.location.href = data.authorizeUrl;
        }).catch(function (error) {
          enterpriseButton.disabled = false;
          setMessage(enterpriseMessage, error.message || "企业登录启动失败，请稍后重试。", "error");
        });
      });

      phoneInput.addEventListener("input", function () {
        phoneInput.value = phoneInput.value.replace(/[^0-9]/g, "").slice(0, 11);
      });
      codeInput.addEventListener("input", function () {
        codeInput.value = codeInput.value.replace(/[^0-9]/g, "").slice(0, 6);
      });
      sendButton.addEventListener("click", function () {
        var phone = phoneInput.value.trim();
        if (!/^1[3-9][0-9]{9}$/.test(phone)) {
          setMessage(message, "请输入正确的 11 位手机号。", "error");
          return;
        }
        sendButton.disabled = true;
        setMessage(message, "正在发送验证码…", "");
        post("/api/send-code", { phone: phone }).then(function () {
          setMessage(message, "验证码已发送，请查收短信。", "ok");
          startCountdown();
        }).catch(function (error) {
          sendButton.disabled = false;
          setMessage(message, error.message || "验证码发送失败，请稍后重试。", "error");
        });
      });
      submitButton.addEventListener("click", function () {
        var phone = phoneInput.value.trim();
        var code = codeInput.value.trim();
        if (!/^1[3-9][0-9]{9}$/.test(phone)) {
          setMessage(message, "请输入正确的 11 位手机号。", "error");
          return;
        }
        if (!/^[0-9]{6}$/.test(code)) {
          setMessage(message, "请输入 6 位短信验证码。", "error");
          return;
        }
        submitButton.disabled = true;
        sendButton.disabled = true;
        setMessage(message, "正在登录…", "");
        post("/api/login", { phone: phone, code: code }).then(function (data) {
          views.enterprise.hidden = true;
          views.sms.hidden = true;
          document.getElementById("done-view").hidden = false;
          document.getElementById("done-name").textContent = data.displayName || data.accountId || "厦小智账号";
        }).catch(function (error) {
          submitButton.disabled = false;
          sendButton.disabled = false;
          setMessage(message, error.message || "登录失败，请稍后重试。", "error");
        });
      });
    })();`;
  return replacePlaceholders(shell({ title: "厦小智 × Magpie 登录", body, script }), {
    __NONCE__: nonce,
    __STATE__: state,
  });
}

export function renderEnterprisePhonePage({ nonce, state, displayName = "" }) {
  const name = String(displayName || "").trim();
  const body = `
      <div class="done compact">
        <div class="check">✓</div>
        <h2>企业身份认证成功</h2>
        <p>__ENTERPRISE_ACCOUNT__</p>
      </div>
      <div class="field">
        <label for="bind-phone">手机号</label>
        <input id="bind-phone" type="tel" inputmode="numeric" autocomplete="tel" maxlength="11" placeholder="请输入 11 位手机号">
      </div>
      <div class="field">
        <label for="bind-code">短信验证码</label>
        <div class="row">
          <input id="bind-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="请输入 6 位验证码">
          <button id="bind-send" class="send" type="button">获取验证码</button>
        </div>
        <span id="bind-count" class="count"></span>
      </div>
      <button id="bind-submit" class="submit" type="button">绑定手机号并完成登录</button>
      <p id="bind-message" class="message" role="status" aria-live="polite"></p>
      <p class="note">手机号仅用于厦小智账号绑定与短信验证，凭据只保存在本机 Magpie 中。</p>`;
  const script = `
    (function () {
      var phoneInput = document.getElementById("bind-phone");
      var codeInput = document.getElementById("bind-code");
      var sendButton = document.getElementById("bind-send");
      var submitButton = document.getElementById("bind-submit");
      var message = document.getElementById("bind-message");
      var count = document.getElementById("bind-count");
      function setMessage(text, kind) {
        message.textContent = text || "";
        message.className = "message" + (kind ? " " + kind : "");
      }
      function post(path, payload) {
        return fetch(path, {
          method: "POST",
          cache: "no-store",
          credentials: "omit",
          headers: {
            "Content-Type": "application/json",
            "X-Login-State": "__STATE__"
          },
          body: JSON.stringify(payload || {})
        }).then(function (response) {
          return response.json().catch(function () {
            return { ok: false, error: "服务返回异常，请稍后重试。" };
          }).then(function (data) {
            if (!response.ok || data.ok === false) {
              throw new Error(data.error || "请求失败，请稍后重试。");
            }
            return data;
          });
        });
      }
      function startCountdown() {
        var seconds = 60;
        sendButton.disabled = true;
        count.textContent = "已发送（" + seconds + " 秒）";
        var timer = window.setInterval(function () {
          seconds -= 1;
          if (seconds <= 0) {
            window.clearInterval(timer);
            sendButton.disabled = false;
            count.textContent = "";
          } else {
            count.textContent = "已发送（" + seconds + " 秒）";
          }
        }, 1000);
      }
      phoneInput.addEventListener("input", function () {
        phoneInput.value = phoneInput.value.replace(/[^0-9]/g, "").slice(0, 11);
      });
      codeInput.addEventListener("input", function () {
        codeInput.value = codeInput.value.replace(/[^0-9]/g, "").slice(0, 6);
      });
      sendButton.addEventListener("click", function () {
        var phone = phoneInput.value.trim();
        if (!/^1[3-9][0-9]{9}$/.test(phone)) {
          setMessage("请输入正确的 11 位手机号。", "error");
          return;
        }
        sendButton.disabled = true;
        setMessage("正在发送验证码…", "");
        post("/api/enterprise/send-code", { phone: phone }).then(function () {
          setMessage("验证码已发送，请查收短信。", "ok");
          startCountdown();
        }).catch(function (error) {
          sendButton.disabled = false;
          setMessage(error.message || "验证码发送失败，请稍后重试。", "error");
        });
      });
      submitButton.addEventListener("click", function () {
        var phone = phoneInput.value.trim();
        var code = codeInput.value.trim();
        if (!/^1[3-9][0-9]{9}$/.test(phone)) {
          setMessage("请输入正确的 11 位手机号。", "error");
          return;
        }
        if (!/^[0-9]{6}$/.test(code)) {
          setMessage("请输入 6 位短信验证码。", "error");
          return;
        }
        submitButton.disabled = true;
        setMessage("正在绑定手机号…", "");
        post("/api/enterprise/bind-phone", { phone: phone, code: code }).then(function (data) {
          document.querySelector(".body").innerHTML =
            '<div class="done"><div class="check">✓</div><h2>登录成功</h2><p>已登录账号：<strong>' +
            escapeHtml(data.displayName || data.accountId || "厦小智账号") +
            "</strong></p><p>请关闭此页面并返回 Magpie。</p></div>";
        }).catch(function (error) {
          submitButton.disabled = false;
          setMessage(error.message || "绑定失败，请稍后重试。", "error");
        });
      });
      function escapeHtml(value) {
        return String(value || "").replace(/[&<>"']/g, function (ch) {
          return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch];
        });
      }
    })();`;
  return replacePlaceholders(
    shell({ title: "厦小智企业登录 · 绑定手机号", body, script }),
    {
      __NONCE__: nonce,
      __STATE__: state,
      __ENTERPRISE_ACCOUNT__: name
        ? `已识别账号：<strong>${escapeHtml(name)}</strong>`
        : "请绑定手机号以完成厦小智账号开通。",
    },
  );
}

export function renderEnterpriseDonePage({ nonce, accountName = "", title = "登录成功", message = "" }) {
  const body = `
      <div class="done">
        <div class="check">✓</div>
        <h2>__DONE_TITLE__</h2>
        <p>已登录账号：<strong>__ACCOUNT_NAME__</strong></p>
        <p>__DONE_MESSAGE__</p>
      </div>`;
  return replacePlaceholders(shell({ title: "厦小智企业登录", body }), {
    __NONCE__: nonce,
    __DONE_TITLE__: escapeHtml(title),
    __ACCOUNT_NAME__: escapeHtml(accountName || "厦小智账号"),
    __DONE_MESSAGE__: escapeHtml(message || "请关闭此页面并返回 Magpie。"),
  });
}

export function renderEnterpriseErrorPage({ nonce, state, message = "" }) {
  const body = `
      <div class="done">
        <div class="check error">!</div>
        <h2>企业登录未完成</h2>
        <p>__ERROR_MESSAGE__</p>
        <p class="more"><a href="/login?state=__ERROR_STATE__">返回登录页</a></p>
      </div>`;
  return replacePlaceholders(shell({ title: "厦小智企业登录", body }), {
    __NONCE__: nonce,
    __ERROR_STATE__: encodeURIComponent(state),
    __ERROR_MESSAGE__: escapeHtml(message || "认证未完成，请返回登录页重新开始。"),
  });
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    return {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[char];
  });
}
