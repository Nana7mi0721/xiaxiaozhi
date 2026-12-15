export function renderLoginPage({ nonce, state }) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>厦小智 × Magpie 登录</title>
  <style nonce="__NONCE__">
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
    }
    .body { padding: 24px 28px 26px; }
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
      margin-top: 6px;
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
    .done h2 { margin: 0 0 8px; font-size: 20px; }
    .done p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.7; }
    .done strong { color: var(--ink); }
    .footer {
      padding: 13px 20px;
      text-align: center;
      color: #7d8da3;
      font-size: 12px;
      background: #f8fbff;
      border-top: 1px solid var(--line);
    }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
  <main class="card">
    <header class="hero">
      <svg class="mark" viewBox="0 0 64 64" aria-hidden="true">
        <defs>
          <linearGradient id="mark-g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#1E88E5"/>
            <stop offset="1" stop-color="#00A9A5"/>
          </linearGradient>
        </defs>
        <rect x="3" y="3" width="58" height="58" rx="15" fill="url(#mark-g)"/>
        <path d="M14 41c6-15 11-15 17-5s11 9 19-13" fill="none" stroke="#fff" stroke-width="4.5" stroke-linecap="round"/>
        <circle cx="45" cy="20" r="3.6" fill="#fff" opacity=".92"/>
      </svg>
      <div>
        <h1>厦小智 × Magpie</h1>
        <p>使用短信验证码登录厦小智账号</p>
      </div>
    </header>
    <section class="body">
      <div id="form-view">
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
        <p class="note">登录凭据只保存在本机 Magpie 中，不会发送到第三方。为调用平台模型，插件会在厦小智「我的空间 › 令牌管理」中创建一个名为「Magpie 插件」的本地令牌。</p>
      </div>
      <div id="done-view" class="done" hidden>
        <div class="check">✓</div>
        <h2>登录成功</h2>
        <p>已登录账号：<strong id="done-name">厦小智账号</strong></p>
        <p>请关闭此页面并返回 Magpie。</p>
      </div>
    </section>
    <footer class="footer">此页面仅在本机 127.0.0.1 上运行</footer>
  </main>
  <script nonce="__NONCE__">
    (function () {
      var STATE = "__STATE__";
      var phoneInput = document.getElementById("phone");
      var codeInput = document.getElementById("code");
      var sendButton = document.getElementById("send");
      var submitButton = document.getElementById("submit");
      var message = document.getElementById("message");
      var count = document.getElementById("count");
      var timer = null;
      var seconds = 0;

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
            "X-Login-State": STATE
          },
          body: JSON.stringify(payload)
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
        seconds = 60;
        sendButton.disabled = true;
        count.textContent = "已发送（" + seconds + " 秒）";
        timer = window.setInterval(function () {
          seconds -= 1;
          if (seconds <= 0) {
            window.clearInterval(timer);
            timer = null;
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
        post("/api/send-code", { phone: phone }).then(function () {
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
        sendButton.disabled = true;
        setMessage("正在登录…", "");
        post("/api/login", { phone: phone, code: code }).then(function (data) {
          document.getElementById("form-view").hidden = true;
          document.getElementById("done-view").hidden = false;
          document.getElementById("done-name").textContent = data.displayName || data.accountId || "厦小智账号";
        }).catch(function (error) {
          submitButton.disabled = false;
          if (!timer) sendButton.disabled = false;
          setMessage(error.message || "登录失败，请稍后重试。", "error");
        });
      });
    })();
  </script>
</body>
</html>`;
  return html
    .replaceAll("__NONCE__", nonce)
    .replaceAll("__STATE__", state);
}
