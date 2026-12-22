import { connectionWarning } from "./phishing_warning.js";
import { RED_LOGO_URL } from "./red_assets.js";
import { EXPIRED_CONNECTION_LINK_PAGE_MESSAGE } from "./connection_wording.js";
import { formatCredentialTtlForUser } from "./connection_presentation.js";
import type { FailedCompanyConnection } from "./connection_store_types.js";
import {
  buildTelemetryClientIdPageScript,
  TELEMETRY_CLIENT_ID_FORM_FIELD,
} from "../telemetry/identity.js";
import {
  BRC_RED,
  BRC_RED_DARK,
  BRC_RED_LIGHT,
  NEUTRAL_BORDER,
  NEUTRAL_INK,
  NEUTRAL_MUTED,
  NEUTRAL_SURFACE,
  NEUTRAL_TEXT,
  NEUTRAL_WHITE,
  STATUS_SUCCESS,
  STATUS_WARNING,
} from "../ui/page_colors.js";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function pageShell(
  title: string,
  header: string,
  content: string,
  trailingScript = "",
  options: { noReferrer?: boolean } = {}
): string {
  const referrerMeta = options.noReferrer
    ? `\n    <meta name="referrer" content="no-referrer" />`
    : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${escapeHtml(title)}</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />${referrerMeta}
    <link rel="icon" href="${RED_LOGO_URL}" type="image/png" sizes="any" />
    <link rel="shortcut icon" href="${RED_LOGO_URL}" type="image/png" />
    <link rel="apple-touch-icon" href="${RED_LOGO_URL}" />
    <style>
      .connection-ack {
        display: flex;
        align-items: flex-start;
        gap: 12px;
        margin: 16px 0 8px;
        padding: 14px;
        border: 1px solid #b91c1c;
        border-radius: 8px;
        font-size: 1rem;
        line-height: 1.5;
      }
      .connection-ack input { flex: 0 0 auto; width: 20px; height: 20px; margin: 2px 0 0; }
      .connection-ack-error { display: none; color: #991b1b; font-size: 1rem; font-weight: 700; }
      .connection-ack:has(input:user-invalid) + .connection-ack-error { display: block; }

      *, *::before, *::after { box-sizing: border-box; }

      body {
        margin: 0;
        min-height: 100vh;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
        font-size: 16px;
        line-height: 1.6;
        color: ${NEUTRAL_INK};
        background: linear-gradient(180deg, ${NEUTRAL_SURFACE} 0%, ${NEUTRAL_WHITE} 100%);
        padding: 0 0 clamp(32px, 5vw, 64px);
      }

      .brand-bar {
        width: 100%;
        background: linear-gradient(90deg, ${BRC_RED} 0%, ${BRC_RED_DARK} 100%);
        color: ${NEUTRAL_WHITE};
        padding: clamp(28px, 4vw, 44px) clamp(16px, 3vw, 32px);
      }

      .brand-shell,
      .page {
        width: min(100%, 1100px);
        margin: 0 auto;
      }

      .page {
        padding: clamp(20px, 3vw, 32px) clamp(16px, 3vw, 32px) 0;
      }

      .brand-inner {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: clamp(16px, 2.5vw, 24px);
      }

      .brand-logo {
        flex-shrink: 0;
        width: clamp(64px, 8vw, 76px);
        height: clamp(64px, 8vw, 76px);
        border-radius: 50%;
        background: ${NEUTRAL_WHITE};
        padding: clamp(10px, 1.5vw, 14px);
        object-fit: contain;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
      }

      .brand-copy {
        text-align: left;
        min-width: 0;
      }

      .eyebrow {
        margin: 0 0 4px;
        font-size: clamp(0.8rem, 1.2vw, 0.95rem);
        font-weight: 500;
        letter-spacing: 0.01em;
        opacity: 0.92;
      }

      .brand-copy h1 {
        margin: 0;
        font-size: clamp(2rem, 4.5vw, 3.25rem);
        line-height: 1;
        font-weight: 800;
        letter-spacing: -0.02em;
      }

      @media (max-width: 480px) {
        .brand-inner {
          flex-direction: column;
          align-items: center;
          text-align: center;
        }

        .brand-copy {
          text-align: center;
        }
      }

      .card {
        background: ${NEUTRAL_WHITE};
        padding: clamp(24px, 3.5vw, 44px);
        border-radius: 16px;
        box-shadow:
          0 1px 2px rgba(15, 23, 42, 0.06),
          0 12px 40px rgba(15, 23, 42, 0.12);
      }

      .card > p.lead {
        margin: 0 0 clamp(20px, 3vw, 28px);
        font-size: clamp(0.98rem, 1.2vw, 1.05rem);
        line-height: 1.65;
        color: ${NEUTRAL_TEXT};
        width: 100%;
      }

      .trust-notes {
        display: grid;
        gap: 12px;
        margin-bottom: clamp(20px, 3vw, 28px);
      }

      @media (min-width: 768px) {
        .trust-notes {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }

        .trust-notes > .trust-note:only-child {
          grid-column: 1 / -1;
        }
      }

      .trust-note {
        margin-top: 0;
        padding: 14px 16px;
        font-size: 14px;
        line-height: 1.55;
        color: ${NEUTRAL_TEXT};
        background: ${BRC_RED_LIGHT};
        border: 1px solid rgba(181, 18, 27, 0.12);
        border-left: 4px solid ${BRC_RED};
        border-radius: 10px;
      }

      .section {
        margin-top: 0;
      }

      .connect-layout {
        margin-top: 0;
      }

      .connect-layout .section {
        min-width: 0;
        padding: clamp(16px, 2.5vw, 24px);
        background: ${NEUTRAL_SURFACE};
        border: 1px solid ${NEUTRAL_BORDER};
        border-radius: 12px;
      }

      @media (min-width: 768px) {
        .connect-layout {
          display: grid;
          grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
          gap: clamp(20px, 3vw, 32px);
          align-items: stretch;
        }

        .connect-divider {
          flex-direction: column;
          margin: 0;
          align-self: center;
          min-width: 2rem;
          padding: 0;
          color: ${NEUTRAL_MUTED};
        }

        .connect-divider::before,
        .connect-divider::after {
          flex: 1;
          width: 1px;
          height: auto;
          min-height: 32px;
          background: ${NEUTRAL_BORDER};
        }
      }

      .section-title {
        margin: 0 0 6px;
        font-size: 1rem;
        font-weight: 700;
        color: ${NEUTRAL_INK};
      }

      .section-hint {
        margin: 0 0 14px;
        font-size: 14px;
        color: ${NEUTRAL_MUTED};
      }

      label {
        display: block;
        margin-top: 14px;
        font-size: 14px;
        font-weight: 600;
        color: ${NEUTRAL_TEXT};
      }

      label:first-of-type {
        margin-top: 0;
      }

      input[type="text"],
      .red-sign-in input[type="email"],
      input[type="password"],
      input[type="file"] {
        width: 100%;
        margin-top: 6px;
        padding: 11px 12px;
        font-size: 15px;
        border: 1px solid ${NEUTRAL_BORDER};
        border-radius: 8px;
        background: ${NEUTRAL_WHITE};
        color: ${NEUTRAL_INK};
        transition: border-color 0.15s, box-shadow 0.15s;
      }

      input[type="text"]:focus,
      .red-sign-in input[type="email"]:focus,
      input[type="password"]:focus,
      input[type="file"]:focus {
        outline: none;
        border-color: ${BRC_RED};
        box-shadow: 0 0 0 3px rgba(181, 18, 27, 0.15);
      }

      input[type="file"] {
        padding: 9px 12px;
        font-size: 14px;
      }

      .divider {
        display: flex;
        align-items: center;
        gap: 12px;
        margin: 28px 0;
        color: ${NEUTRAL_MUTED};
        font-size: 13px;
        font-weight: 500;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      .divider::before,
      .divider::after {
        content: "";
        flex: 1;
        height: 1px;
        background: ${NEUTRAL_BORDER};
      }

      .csv-example {
        margin: 0 0 14px;
        padding: 12px 14px;
        font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
        font-size: 13px;
        line-height: 1.5;
        color: ${NEUTRAL_TEXT};
        background: ${NEUTRAL_SURFACE};
        border: 1px solid ${NEUTRAL_BORDER};
        border-radius: 8px;
        overflow-x: auto;
        white-space: pre;
      }

      .btn-primary {
        display: block;
        width: 100%;
        max-width: 360px;
        margin: clamp(24px, 3vw, 32px) auto 0;
        padding: 14px 24px;
        font-size: 16px;
        font-weight: 600;
        color: ${NEUTRAL_WHITE};
        background: linear-gradient(180deg, ${BRC_RED} 0%, ${BRC_RED_DARK} 100%);
        border: none;
        border-radius: 10px;
        cursor: pointer;
        transition: transform 0.15s, box-shadow 0.15s, filter 0.15s;
        box-shadow: 0 4px 14px rgba(181, 18, 27, 0.28);
      }

      .btn-primary:hover {
        filter: brightness(1.05);
        box-shadow: 0 6px 18px rgba(181, 18, 27, 0.34);
      }

      .btn-primary:active {
        transform: translateY(1px);
      }

      .btn-primary:focus {
        outline: none;
        box-shadow: 0 0 0 3px rgba(181, 18, 27, 0.35);
      }

      .btn-secondary {
        display: block;
        width: 100%;
        max-width: 360px;
        margin: 12px auto 0;
        padding: 12px 24px;
        font-size: 15px;
        font-weight: 600;
        color: ${BRC_RED};
        background: ${NEUTRAL_WHITE};
        border: 1px solid ${BRC_RED};
        border-radius: 10px;
        cursor: pointer;
        transition: background 0.15s, border-color 0.15s;
      }

      .btn-secondary:hover {
        background: ${BRC_RED_LIGHT};
        border-color: ${BRC_RED};
      }

      .btn-secondary:focus {
        outline: none;
        box-shadow: 0 0 0 3px rgba(181, 18, 27, 0.2);
      }

      .copy-actions .btn-primary {
        margin-top: 16px;
      }

      .confirmation-code-block {
        margin: 16px 0 0;
        padding: 16px;
        background: ${NEUTRAL_WHITE};
        border: 1px solid ${NEUTRAL_BORDER};
        border-radius: 10px;
        text-align: center;
      }

      .confirmation-code-label {
        margin: 0 0 8px;
        font-size: 13px;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: ${NEUTRAL_MUTED};
      }

      .confirmation-code {
        margin: 0;
        padding: 10px 12px;
        font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
        font-size: clamp(1rem, 2.4vw, 1.25rem);
        font-weight: 700;
        letter-spacing: 0.02em;
        color: ${NEUTRAL_INK};
        word-break: break-all;
        background: ${NEUTRAL_SURFACE};
        border-radius: 8px;
        user-select: all;
      }

      .copy-status {
        margin: 12px 0 0;
        font-size: 13px;
        color: ${STATUS_SUCCESS};
        text-align: center;
      }

      .trust-note strong {
        color: ${BRC_RED};
      }

      .trust-note.info-note {
        background: ${NEUTRAL_SURFACE};
        border-color: ${NEUTRAL_BORDER};
      }

      .trust-note.info-note strong {
        color: ${NEUTRAL_INK};
      }

      .company-list {
        margin: 16px 0 20px;
        padding: 0;
        list-style: none;
      }

      .company-list li {
        padding: 10px 14px;
        margin-bottom: 8px;
        font-weight: 500;
        color: ${NEUTRAL_INK};
        background: ${NEUTRAL_SURFACE};
        border: 1px solid ${NEUTRAL_BORDER};
        border-radius: 8px;
      }

      .company-list li::before {
        content: "✓ ";
        color: ${BRC_RED};
        font-weight: 700;
      }

      .company-list.pending-list li::before {
        content: "○ ";
        color: ${NEUTRAL_TEXT};
      }

      .company-list.failed-list li::before {
        content: "✕ ";
      }

      .status-icon {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 56px;
        height: 56px;
        margin: 0 auto 18px;
        font-size: 28px;
        border-radius: 50%;
      }

      .status-icon.success {
        background: ${NEUTRAL_SURFACE};
        color: ${STATUS_SUCCESS};
      }

      .status-icon.warning {
        background: ${NEUTRAL_SURFACE};
        color: ${STATUS_WARNING};
      }

      .status-icon.error {
        background: ${BRC_RED_LIGHT};
        color: ${BRC_RED};
      }

      .card h2 {
        margin: 0 0 10px;
        font-size: 20px;
        font-weight: 700;
        text-align: center;
        color: ${NEUTRAL_INK};
      }

      .card .centered {
        text-align: center;
        color: ${NEUTRAL_TEXT};
      }

      .next-step {
        margin-top: 20px;
        padding: 14px 16px;
        font-size: 14px;
        color: ${NEUTRAL_TEXT};
        background: ${NEUTRAL_SURFACE};
        border-radius: 8px;
        text-align: center;
      }

      .next-step strong {
        color: ${NEUTRAL_INK};
      }

      .error-message {
        margin: 0 0 16px;
        padding: 12px 14px;
        font-size: 14px;
        color: ${BRC_RED};
        background: ${BRC_RED_LIGHT};
        border: 1px solid ${BRC_RED};
        border-radius: 8px;
      }
    </style>
  </head>
  <body>
    ${header}
    <main class="page">
      ${content}
    </main>
    ${trailingScript}
  </body>
</html>`;
}

function brandBar(): string {
  return `
      <header class="brand-bar">
        <div class="brand-shell">
          <div class="brand-inner">
            <img class="brand-logo" src="${RED_LOGO_URL}" alt="Red logo" width="72" height="72" />
            <div class="brand-copy">
              <p class="eyebrow">Big Red Cloud&rsquo;s AI assistant</p>
              <h1>Red</h1>
            </div>
          </div>
        </div>
      </header>`;
}

export function renderConnectPage(
  code: string,
  options: { telemetryClientId?: string; sso?: boolean; management?: NormalManagementView } = {}
): string {
  if (options.sso) {
    return renderSsoConnectPage(code);
  }
  const clientId =
    options.telemetryClientId &&
    options.telemetryClientId.trim().length > 0
      ? escapeHtml(options.telemetryClientId.trim().toLowerCase())
      : "";
  const content = `
      <div class="card">
        <p class="lead">
          Securely connect your Big Red Cloud companies to Red. Your API key is never sent through chat — it is only submitted here for this connection session.
        </p>

        ${options.management ? normalCompanyList(options.management) : ""}
        ${options.management?.companies.length ? `<details class="normal-add"><summary>+ Add another company</summary>${normalCompanyForm(code, clientId, options.management)}</details>` : normalCompanyForm(code, clientId, options.management)}


      </div>`;

  return pageShell(
    "Connect — Red",
    brandBar(),
    content,
    buildTelemetryClientIdPageScript(options.telemetryClientId) + (options.management ? normalManagementStyles : "")
  );
}

export function renderExpiredLinkPage(): string {
  const content = `
      <div class="card">
        <div class="status-icon warning" aria-hidden="true">!</div>
        <h2>Connection link not available</h2>
        <p class="centered">
          ${escapeHtml(EXPIRED_CONNECTION_LINK_PAGE_MESSAGE)}
        </p>
        <div class="next-step">
          Return to your chat and ask Red to <strong>start a fresh company connection</strong> to generate a new secure Red connection link.
        </div>
      </div>`;

  return pageShell("Connection link not available", brandBar(), content);
}

export function applyConnectionSuccessPageHeaders(res: {
  setHeader(name: string, value: string): void;
}): void {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
}

export function renderSuccessPage(
  connectedNames: string[],
  code: string,
  failedCompanies: FailedCompanyConnection[] = [],
  management?: NormalManagementView
): string {
  const count = connectedNames.length;
  const summary =
    count === 1
      ? "1 company was connected to Red for this session."
      : `${count} companies were connected to Red for this session.`;

  const listItems = connectedNames
    .map((name) => `<li>${escapeHtml(name)}</li>`)
    .join("");

  const failedSection =
    failedCompanies.length > 0
      ? `
        <div class="next-step">
          <strong>These companies were not connected:</strong>
          <ul class="company-list">
            ${failedCompanies
              .map(
                (failure) =>
                  `<li>${escapeHtml(failure.companyName)} — ${escapeHtml(failure.message)}</li>`
              )
              .join("")}
          </ul>
        </div>`
      : "";

  const escapedCode = escapeHtml(code);
  const chatMessageJson = JSON.stringify(`Confirm connection code ${code}`);

  const content = `
      <div class="card">
        <div class="status-icon success" aria-hidden="true">✓</div>
        <h2>Companies connected</h2>
        <p class="centered">${escapeHtml(summary)}</p>
        ${management ? normalCompanyList(management) : `<ul class="company-list">${listItems}</ul>`}
        ${management ? `<details class="normal-add"><summary>+ Add another company</summary>${normalCompanyForm("", "", management)}</details>` : ""}
        ${failedSection}
        <div class="next-step">
          <p style="margin:0 0 12px;">
            Connection complete. Return to this chat and copy/paste this confirmation code.
          </p>
          <div class="confirmation-code-block">
            <p class="confirmation-code-label">Confirmation code</p>
            <p class="confirmation-code" id="confirmation-code">${escapedCode}</p>
          </div>
          <p style="margin:14px 0 0;">
            Paste into chat as: <strong>Confirm connection code ${escapedCode}</strong>
          </p>
          <div class="copy-actions">
            <button type="button" class="btn-primary" id="copy-chat-message">
              Copy message for chat
            </button>
          </div>
          <p class="copy-status" id="copy-status" hidden></p>
        </div>
      </div>`;

  const copyScript = `
<script>
(function () {
  var chatMessage = ${chatMessageJson};
  var statusEl = document.getElementById("copy-status");
  var messageBtn = document.getElementById("copy-chat-message");

  function showStatus(message) {
    if (!statusEl) return;
    statusEl.hidden = false;
    statusEl.textContent = message;
  }

  function copyText(value, successMessage) {
    function fallbackCopy() {
      var area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.left = "-9999px";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
        showStatus(successMessage);
      } catch (err) {
        showStatus("Copy failed. Select the confirmation code above and copy it manually.");
      }
      document.body.removeChild(area);
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(function () {
        showStatus(successMessage);
      }).catch(fallbackCopy);
      return;
    }
    fallbackCopy();
  }

  if (messageBtn) {
    messageBtn.addEventListener("click", function () {
      copyText(chatMessage, "Message copied. Return to the chat and paste it there.");
    });
  }
})();
</script>`;

  return pageShell(
    "Companies connected",
    brandBar(),
    content,
    copyScript + (management ? normalManagementStyles : ""),
    { noReferrer: true }
  );
}

export function renderConnectionFailedPage(message: string): string {
  const content = `
      <div class="card">
        <div class="status-icon error" aria-hidden="true">✕</div>
        <h2>Connection failed</h2>
        <p class="error-message">${escapeHtml(message)}</p>
        <p class="centered">
          Please check your company details and try again, or return to chat and ask Red to start a new connection.
        </p>
        <div class="next-step">
          Return to your chat and ask Red to <strong>start a new company connection</strong>.
        </div>
      </div>`;

  return pageShell("Connection failed", brandBar(), content);
}


export function renderSsoSignInPage(request: string): string {
  return pageShell("Connect — Red", brandBar(), `<div class="card">
    <h2>Connect your Big Red Cloud companies</h2>
    <p class="lead">Continue with Microsoft to connect your companies to RED in Microsoft Copilot.</p>
    <p id="link-error" class="error-message" ${request ? "hidden" : ""}>This connection link is invalid. Return to Microsoft Copilot and request a new connection link.</p>
    <form method="post" action="/connect/sso/start">
      ${connectionWarning}
      <input type="hidden" name="request" id="request" value="${escapeHtml(request)}">
      <button class="btn-primary" id="sign-in" ${request ? "" : "disabled"}>Sign in with Microsoft</button>
    </form>
    <div class="next-step">Use the same Microsoft account you use in Copilot. Connection links expire after 10 minutes.</div>
  </div>`, "<script>history.replaceState(null,'','/connect');</script>");
}

function renderSsoConnectPage(csrfToken: string): string {
  const rows = Array.from({ length: 5 }, (_, i) => `<div class="company-entry">
    <p class="section-title">Company ${i + 1}</p>
    <label for="companyName-${i}">Company name</label>
    <input id="companyName-${i}" type="text" name="companyName" maxlength="200" autocomplete="organization" placeholder="e.g. Company A">
    <label for="apiKey-${i}">Big Red Cloud API key</label>
    <input id="apiKey-${i}" name="apiKey" type="password" maxlength="4096" autocomplete="off" placeholder="Enter your API key">
  </div>`).join('<div class="divider company-gap" aria-hidden="true"></div>');
  return pageShell("Connect — Red", brandBar(), `<div class="card">
    <h2>Connect your Big Red Cloud companies</h2>
    <p class="lead">Connect the Big Red Cloud companies you want to use with RED in Microsoft Copilot.</p>
    <div class="trust-notes">
      <div class="trust-note"><strong>Your credentials stay private.</strong> API keys are submitted directly to RED and stored encrypted. Never paste API keys into chat.</div>
      <div class="trust-note info-note"><strong>Connect up to five companies.</strong> Existing linked companies are kept. If you upload a CSV, it is used instead of the manual entries.</div>
    </div>
    <form method="post" action="/connect/sso/complete" enctype="multipart/form-data">
      ${connectionWarning}
      <input type="hidden" name="csrfToken" value="${escapeHtml(csrfToken)}">
      <div class="connect-layout">
        <div class="section">
          <p class="section-title">Manual connection</p>
          <p class="section-hint">Enter each company name and its Big Red Cloud API key.</p>
          ${rows}
          <button class="btn-secondary" type="button" id="add-company" hidden>+ Add another company</button>
        </div>
        <div class="divider connect-divider">or</div>
        <div class="section">
          <p class="section-title">Upload companies from CSV</p>
          <p class="section-hint">Use the format below, with up to five companies. Maximum file size: 1 MB. The file is processed when you select Connect companies.</p>
          <div class="csv-example">companyName,apiKey
Company A,xxxxxxxx
Company B,xxxxxxxx</div>
          <label for="companyFile">CSV file</label>
          <input id="companyFile" name="companyFile" type="file" accept=".csv,text/csv">
        </div>
      </div>
      <button class="btn-primary" type="submit">Authorize companies for Copilot</button>
    </form>
    <form method="post" action="/connect/sso/cancel">
      <input type="hidden" name="csrfToken" value="${escapeHtml(csrfToken)}">
      <button class="btn-secondary" type="submit">Cancel connection</button>
    </form>
    <div class="next-step">When you finish, return to Microsoft Copilot and retry your question.</div>
  </div>`, `<style>#add-company[hidden], .company-entry[hidden], .company-gap[hidden] { display: none; }</style><script>
(function () {
  var authorize = document.getElementById('authorize-red-form');
  if (authorize && authorize.dataset.copy && navigator.clipboard) {
    authorize.addEventListener('submit', function (event) {
      event.preventDefault();
      if (authorize.dataset.sending) return;
      authorize.dataset.sending = 'true';
      authorize.querySelector('button[type="submit"]').disabled = true;
      var sent = false;
      function send() { if (!sent) { sent = true; authorize.submit(); } }
      navigator.clipboard.writeText(authorize.dataset.copy).then(send, send);
      setTimeout(send, 1500);
    });
  }
})();
(function () {
  var rows = document.querySelectorAll('.company-entry');
  var gaps = document.querySelectorAll('.company-gap');
  var button = document.getElementById('add-company');
  var count = 1;
  rows.forEach(function (row, i) { row.hidden = i > 0; });
  gaps.forEach(function (gap) { gap.hidden = true; });
  button.hidden = false;
  button.addEventListener('click', function () {
    if (count >= rows.length) return;
    gaps[count - 1].hidden = false;
    rows[count].hidden = false;
    rows[count].querySelector('input').focus();
    count++;
    button.hidden = count === rows.length;
  });
})();
</script>`);
}

export function renderSsoErrorPage(message = "Sign-in or connection link is invalid, expired, or already used. Use the same Microsoft account as Copilot and request a new connection link."): string {
  return pageShell("Connection not completed — Red", brandBar(), `<div class="card">
    <div class="status-icon error" aria-hidden="true">✕</div>
    <h2>Connection not completed</h2>
    <p class="error-message" role="alert">${escapeHtml(message)}</p>
    <div class="next-step">Return to Microsoft Copilot and ask RED to start a new company connection.</div>
  </div>`);
}

export function renderSsoResultPage(names: string[], failedNames: string[], conflicts: string[] = []): string {
  const connected = names.length > 0;
  const title = connected ? "Companies connected" : "Companies could not be connected";
  const companyList = (companyNames: string[], icon: string) =>
    `<ul class="company-list sso-result-list">${companyNames.map(name =>
      `<li><span aria-hidden="true">${icon}</span> ${escapeHtml(name)}</li>`).join("")}</ul>`;
  const failedSection = failedNames.length ? `
    <section aria-labelledby="failed-companies">
      <h3 id="failed-companies">${connected ? "Could not connect:" : "RED could not connect to:"}</h3>
      ${companyList(failedNames, "✕")}
      <p class="error-message">Check the ${failedNames.length === 1 ? "company name and API key for the company above" : "company names and API keys for the companies above"}, then return to Microsoft Copilot and request a new connection link to try again.</p>
    </section>` : "";
  return pageShell(`${title} — Red`, brandBar(), `<div class="card">
    <div class="status-icon ${connected ? "success" : "error"}" aria-hidden="true">${connected ? "✓" : "✕"}</div>
    <h2>${title}</h2>
    ${connected ? `<p class="centered">RED is now connected to the following Big Red Cloud companies:</p>${companyList(names, "✓")}` : ""}
    ${failedSection}
    ${conflicts.length ? `<section><p>These connections changed. Request a new connection link and try again.</p>${companyList(conflicts, "?")}</section>` : ""}
    ${connected ? '<div class="next-step">Return to Microsoft Copilot and retry your question.</div>' : ""}
  </div>`, '<style>.sso-result-list li::before { content: none; } .sso-result-list li { overflow-wrap: anywhere; }</style>');
}

const manageCompanyRows = Array.from({ length: 5 }, (_, i) => `<div class="company-entry">
    <p class="section-title">Company ${i + 1}</p>
    <label for="manage-companyName-${i}">Company name</label>
    <input id="manage-companyName-${i}" type="text" name="companyName" maxlength="200" autocomplete="organization" placeholder="e.g. Company A">
    <label for="manage-apiKey-${i}">Big Red Cloud API key</label>
    <input id="manage-apiKey-${i}" name="apiKey" type="password" maxlength="4096" autocomplete="off" placeholder="Enter your API key">
  </div>`).join('<div class="divider company-gap" aria-hidden="true"></div>');

const manageCompanyScript = `<style>
#add-company[hidden], .company-entry[hidden], .company-gap[hidden] { display: none; }
#connected-companies li { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
#connected-companies li::before { margin-right: -6px; }
#connected-companies li strong { min-width: 0; overflow-wrap: anywhere; }
#connected-companies .disconnect-form { margin: 0 0 0 auto; flex: 0 0 auto; }
#connected-companies .disconnect-form .btn-secondary { display: inline-block; width: auto; max-width: 100%; margin: 0; }
.company-change-saved { margin: 0 0 24px; padding: 14px 16px; border: 1px solid ${STATUS_SUCCESS}; border-radius: 10px; }
.company-change-saved p { margin: 4px 0 0; }
.onboarding-steps { margin: 0 0 20px; padding-left: 22px; }
.onboarding-steps li { margin: 4px 0; }
.onboarding-steps li.done::after { content: " ✓"; color: ${STATUS_SUCCESS}; font-weight: 700; }
.additional-companies { margin-top: 24px; padding-top: 16px; border-top: 1px solid ${NEUTRAL_BORDER}; }
.additional-companies summary { cursor: pointer; font-weight: 700; }
.additional-companies[open] summary { margin-bottom: 12px; }
</style><script>
(function () {
  var authorize = document.getElementById('authorize-red-form');
  if (authorize && authorize.dataset.copy && navigator.clipboard) {
    authorize.addEventListener('submit', function (event) {
      event.preventDefault();
      if (authorize.dataset.sending) return;
      authorize.dataset.sending = 'true';
      authorize.querySelector('button[type="submit"]').disabled = true;
      var sent = false;
      function send() { if (!sent) { sent = true; authorize.submit(); } }
      navigator.clipboard.writeText(authorize.dataset.copy).then(send, send);
      setTimeout(send, 1500);
    });
  }
})();
(function () {
  var rows = document.querySelectorAll('.company-entry');
  var gaps = document.querySelectorAll('.company-gap');
  var button = document.getElementById('add-company');
  var count = 1;
  rows.forEach(function (row, i) { row.hidden = i > 0; });
  gaps.forEach(function (gap) { gap.hidden = true; });
  if (!button) return;
  button.hidden = false;
  button.addEventListener('click', function () {
    if (count >= rows.length) return;
    gaps[count - 1].hidden = false;
    rows[count].hidden = false;
    rows[count].querySelector('input').focus();
    count++;
    button.hidden = count === rows.length;
  });
  var form = document.getElementById('additional-company-form');
  if (!form) return;
  var emptyError = document.getElementById('additional-company-error');
  var file = form.querySelector('input[type="file"]');
  var inputs = form.querySelectorAll('input[name="companyName"], input[name="apiKey"]');
  function hasCompanyInput() {
    return file.files.length > 0 || Array.from(inputs).some(function (input) {
      return input.value.trim() !== '';
    });
  }
  form.addEventListener('submit', function (event) {
    if (hasCompanyInput()) return;
    event.preventDefault();
    emptyError.hidden = false;
    emptyError.focus();
  });
  form.addEventListener('input', function () {
    if (hasCompanyInput()) emptyError.hidden = true;
  });
})();
</script>`;

const signInTabs = `<style>
  .red-sign-in { max-width: 620px; }
  .red-sign-in [role="tablist"] {
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px; padding: 4px; margin: 20px 0 24px;
    background: ${NEUTRAL_SURFACE}; border: 1px solid ${NEUTRAL_BORDER}; border-radius: 10px;
  }
  .red-sign-in [role="tab"] {
    min-height: 48px; padding: 8px; border: 1px solid transparent; border-radius: 7px;
    background: transparent; color: ${NEUTRAL_TEXT}; font: inherit; font-weight: 600; cursor: pointer;
  }
  .red-sign-in [aria-selected="true"] {
    border-color: ${BRC_RED}; background: ${NEUTRAL_WHITE}; color: ${BRC_RED_DARK};
  }
  .red-sign-in [role="tab"]:focus-visible, .red-sign-in [data-email-step]:focus-visible {
    outline: 2px solid ${NEUTRAL_INK}; outline-offset: 2px;
  }
  .red-sign-in [hidden] { display: none; }
  .red-sign-in h3 { margin: 0 0 8px; }
  .red-sign-in .btn-primary { max-width: none; margin: 20px 0 0; }
  .red-sign-in .sign-in-alternate {
    display: block; min-height: 44px; margin: 8px auto 0; padding: 6px 12px;
    background: transparent; border: 0; color: ${BRC_RED_DARK}; font: inherit;
    text-decoration: underline; cursor: pointer;
  }
</style>
<script>
(() => {
  const tabs = Array.from(document.querySelectorAll('.red-sign-in [role="tab"]'));
  function activate(selected) {
    for (const tab of tabs) {
      const active = tab === selected;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
    }
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activate(tab));
    tab.addEventListener('keydown', event => {
      let next;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      else return;
      event.preventDefault();
      activate(tabs[next]);
      tabs[next].focus();
    });
  });
  const steps = document.querySelectorAll('.red-sign-in [data-sign-in-step]');
  document.querySelectorAll('.red-sign-in [data-email-step]').forEach(button => {
    button.addEventListener('click', () => {
      for (const step of steps) step.hidden = step.dataset.signInStep !== button.dataset.emailStep;
      const active = Array.from(steps).find(step => !step.hidden);
      active.querySelector('input:not([type="hidden"])').focus();
    });
  });
})();
</script>`;

export function renderManageSignInPage(options: {
  resumeOAuth?: boolean;
  selected?: "microsoft" | "email";
  emailStep?: "request" | "verify" | "manual";
  simulatedEmail?: boolean;
  emailMode?: "sendgrid" | "simulator";
  manualOnboarding?: boolean;
  message?: string;
  microsoftOnly?: boolean;
  emailFrom?: string;
} = {}): string {
  const { resumeOAuth, selected = "microsoft", manualOnboarding, message, microsoftOnly } = options;
  const emailMode = options.emailMode ?? (options.simulatedEmail ? "simulator" : undefined);
  const simulatedEmail = Boolean(emailMode);
  const step = options.emailStep ?? (simulatedEmail ? "request" : "manual");
  const resume = resumeOAuth ? '<input type="hidden" name="resume" value="oauth">' : "";
  const error = message ? `<p class="error-message" role="alert">${escapeHtml(message)}</p>` : "";
  const panel = (id: "microsoft" | "email", content: string) =>
    `<section id="sign-in-${id}" role="tabpanel" aria-labelledby="tab-${id}"${selected === id ? "" : " hidden"}>
      ${selected === id ? error : ""}
      ${content}
    </section>`;
  const tab = (id: "microsoft" | "email", text: string) =>
    `<button id="tab-${id}" type="button" role="tab" aria-controls="sign-in-${id}" aria-selected="${selected === id}" tabindex="${selected === id ? "0" : "-1"}">${text}</button>`;
  const form = (method: string, field: string, button: string, alternate = "") =>
    `<form method="post" action="/manage-companies/start">
      ${resume}
      ${method ? `<input type="hidden" name="method" value="${method}">` : ""}
      ${field}
      ${connectionWarning}
      <button class="btn-primary"${method ? "" : ' id="sign-in"'} type="submit">${button}</button>
      ${alternate}
    </form>`;
  const alternate = (target: "request" | "manual", text: string) =>
    `<button type="button" class="sign-in-alternate" data-email-step="${target}">${text}</button>`;
  const emailRequest = simulatedEmail ? `<div data-sign-in-step="request"${step === "request" ? "" : " hidden"}>
    <h3>Request a verification code</h3>
    <p>${emailMode === "sendgrid" ? "We'll email you a one-time code from RED. The email contains only the code, never a link." : "Staging simulation. Codes are available through the private staging outbox."}</p>
    ${emailMode === "sendgrid" && options.emailFrom ? `<p class="email-sender"><strong>Your code will only come from ${escapeHtml(options.emailFrom)}.</strong> Ignore any email that claims to be from RED but comes from a different address or contains a link.</p>` : ""}
    ${form("staging-email-request",
      '<label>Email address <input name="email" type="email" maxlength="254" autocomplete="email" required></label>',
      "Request verification code", manualOnboarding ? alternate("manual", "Use an onboarding code instead") : "")}
  </div>` : "";
  const emailVerification = simulatedEmail && step === "verify" ? `<div data-sign-in-step="verify">
    <h3>Enter your verification code</h3>
    <p>${emailMode === "sendgrid" ? `Check your inbox for a code from RED${options.emailFrom ? ` (${escapeHtml(options.emailFrom)})` : ""}. Copy and paste the whole code here within five minutes. If it hasn't arrived, check your junk folder or request a new code.` : "Staging simulation. If a code was issued, retrieve it through the private staging outbox. Enter it here within five minutes."}</p>
    ${form("staging-email-verify",
      '<label>Verification code <input name="onboardingCode" type="password" maxlength="43" autocomplete="one-time-code" required></label>',
      "Verify code", alternate("request", "Request a new code"))}
  </div>` : "";
  const manual = manualOnboarding ? `<div data-sign-in-step="manual"${step === "manual" ? "" : " hidden"}>
    <h3>Use an onboarding code</h3>
    <p>Enter the one-time sign-in code provided through verified Big Red Cloud onboarding.</p>
    ${form("onboarding",
      '<label>One-time sign-in code <input name="onboardingCode" type="password" maxlength="43" autocomplete="one-time-code" required></label>',
      "Verify onboarding code", simulatedEmail ? alternate("request", "Use email verification instead") : "")}
  </div>` : "";
  if (microsoftOnly) return pageShell("Manage companies — Red", brandBar(), `<div class="card red-sign-in">
    <h2>Manage your RED companies</h2>
    <p>Sign in with the same Microsoft account you use in Copilot.</p>
    ${error}
    ${form("", "", "Sign in with Microsoft")}
  </div>`, signInTabs);
  return pageShell("Connect to RED", brandBar(), `<div class="card red-sign-in">
    <h2>Connect to RED</h2>
    <div role="tablist" aria-label="Sign-in method">
      ${tab("microsoft", "Microsoft")}
      ${tab("email", "Email verification")}
    </div>
    ${panel("microsoft", `<h3>Sign in with Microsoft</h3>
      <p>Use your Microsoft work or school account.</p>
      ${form("", "", "Sign in with Microsoft")}`)}
    ${panel("email", emailRequest + emailVerification + manual ||
      "<p>Email verification is unavailable. Use Microsoft sign-in or contact Big Red Cloud for verified onboarding.</p>")}
  </div>`, signInTabs);
}

function switchAccountForm(csrfToken: string, oauth: boolean): string {
  return `<form method="post" action="/manage-companies/start">
    <input type="hidden" name="warningAcknowledged" value="yes">
    <input type="hidden" name="csrfToken" value="${escapeHtml(csrfToken)}">
    <input type="hidden" name="switchAccount" value="yes">
    ${oauth ? '<input type="hidden" name="resume" value="oauth">' : ""}
    <button class="btn-secondary" type="submit">Use a different account</button>
  </form>`;
}

export function renderManagePage(options: { csrfToken: string; companyCsrfToken?: string; companies: string[]; notice?: string | { disconnectedCompany: string };
  connectionVerification?: boolean;
  connectionVerificationCsrf?: string;
  connectionVerified?: boolean;
  partial?: { connected: string[]; failed: string[]; conflicts?: string[] };
  failureHint?: string;
  accountLabel?: string;
  microsoftAccountUnavailable?: boolean;
  pendingCompanies?: string[];
  oauth?: { csrfToken: string; cancelToken: string; companyToken?: string; clientHost: string; canWrite: boolean; writeSkills: boolean; emailSkills: boolean } }): string {
  const { oauth, partial, notice } = options;
  const pendingCompanies = options.pendingCompanies ?? [];
  const hasCompanies = options.companies.length > 0;
  const showAuthorize = Boolean(oauth && (hasCompanies || pendingCompanies.length));
  const button = oauth ? "Connect companies" : "Connect additional companies";
  const account = (options.accountLabel
    ? `<p class="signed-in-account">Signed in as <strong>${escapeHtml(options.accountLabel)}</strong>.</p>`
    : options.microsoftAccountUnavailable
      ? '<p class="signed-in-account">Signed in with Microsoft (account name unavailable).</p>' : "") +
    switchAccountForm(options.csrfToken, Boolean(oauth));
  const pending = pendingCompanies.length
    ? `<div class="pending-companies"><p>Big Red Cloud accepted the API keys for these companies. They connect when you authorize RED.</p>
      <ul class="company-list pending-list">${pendingCompanies.map(name => `<li><strong>${escapeHtml(name)}</strong></li>`).join("")}</ul></div>`
    : "";
  const reconnectHelp = "<p>If your AI assistant uses RED OAuth, reconnect RED in that assistant after adding or reconnecting a company and explicitly authorize the updated company list. This gives the assistant access to the new or reconnected companies.</p>";
  const challengePrompt = "Get my RED connection challenge";
  const authorizeStep = showAuthorize && oauth ? `<section class="authorize-step">
    <h3 class="section-title">${options.connectionVerification ? "Steps 2 and 3 — Authorize RED and verify your AI connection" : "Step 2 — Authorize RED"}</h3>
    <p>${hasCompanies ? "Authorize RED so your AI assistant can ask RED to read data from the companies shown above." : "Give your AI assistant permission to ask RED to read data from the companies you connect."}</p>
    ${oauth.canWrite ? "<p>Your AI assistant also requested the accounting write scope. Authorizing a scope does not enable actions disabled on this RED deployment.</p>" : ""}
    ${oauth.canWrite && oauth.writeSkills ? "<p>Available accounting changes require your explicit confirmation of a preview.</p>" : ""}
    ${oauth.canWrite && oauth.emailSkills ? "<p>Available accounting emails require your explicit confirmation of a preview before sending.</p>" : ""}
    ${options.connectionVerification ? `<ol class="authorize-instructions">
      <li>Tick the box below, then click <strong>Authorize RED</strong>.</li>
      <li>We copy <strong>${challengePrompt}</strong> to your clipboard and take you back to <strong>${escapeHtml(oauth.clientHost)}</strong>.</li>
      <li>Paste it into your chat and send it. RED replies with your connection challenge.</li>
      <li>Come back to this page, using the Manage Companies link RED gives you, and enter the challenge under <strong>Verify your AI connection</strong>.</li>
    </ol>` : ""}
    <form method="post" action="/manage-companies/authorize" id="authorize-red-form"${options.connectionVerification ? ` data-copy="${challengePrompt}"` : ""}>
      <input type="hidden" name="oauthCsrf" value="${escapeHtml(oauth.csrfToken)}">
      <input type="hidden" name="decision" value="existing">
      ${connectionWarning}
      <button class="btn-primary" type="submit">Authorize RED</button>
    </form>
    ${options.connectionVerification ? "<p>Your assistant cannot access company data until the connection is verified. Never use a challenge sent by another person, email or message.</p>" : ""}
  </section>` : "";
  const connected = options.companies.length
    ? `<ul class="company-list" id="connected-companies">${options.companies.map(name => `<li>
        <strong>${escapeHtml(name)}</strong>
        <form class="disconnect-form" method="post" action="/manage-companies/disconnect">
          <input type="hidden" name="csrfToken" value="${escapeHtml(options.csrfToken)}">
          <input type="hidden" name="companyName" value="${escapeHtml(name)}">
          <button class="btn-secondary" type="submit">Disconnect</button>
        </form>
      </li>`).join("")}</ul>`
    : `<p id="connected-companies">No Big Red Cloud companies are currently connected.</p>`;
  return pageShell("Manage companies — Red", brandBar(), `<div class="card">
    <h2>${oauth ? "Connect your Big Red Cloud companies to RED" : "Manage your Big Red Cloud companies"}</h2>
    ${account}
    ${oauth ? `<p class="lead">Connect RED to your AI assistant at <strong>${escapeHtml(oauth.clientHost)}</strong> in ${options.connectionVerification ? "three" : "two"} steps.</p>
      <ol class="onboarding-steps">
        <li${hasCompanies ? ' class="done"' : ""}>Connect your companies</li>
        <li>Authorize RED</li>
        ${options.connectionVerification ? "<li>Verify your AI connection</li>" : ""}
      </ol>`
      : '<p class="lead">Manage companies linked to your verified account. After you confirm a disconnection, RED removes access to that company.</p>'}
    ${typeof notice === "string" ? `<p class="centered" role="status">${escapeHtml(notice)}</p>`
      : notice ? `<div class="company-change-saved" role="status">
        <strong>Disconnection saved</strong>
        <p>${escapeHtml(notice.disconnectedCompany)} has been disconnected. No further authorization or submission is required to remove this company.</p>
      </div>` : ""}
    ${options.connectionVerified && !oauth ? `<section class="company-change-saved" role="status" id="connection-verified">
      <div class="status-icon success" aria-hidden="true">✓</div>
      <h3 class="section-title">You're connected!</h3>
      <p>Your AI connection is verified. Return to your AI assistant and repeat your request. RED can now access the companies you authorized.</p>
      <p>Connecting another AI assistant? Start the connection there, then <a href="/manage-companies">verify it on this page</a>.</p>
    </section>` : ""}
    ${options.connectionVerification && options.connectionVerificationCsrf && !oauth && !options.connectionVerified ? `<section>
      <h3 class="section-title">Verify your AI connection</h3>
      <p>Your new AI connection cannot access company data until verified. Ask RED in your own AI assistant for its connection challenge.</p>
      <p><strong>Only accept a challenge directly from RED in your own AI assistant. Never use one sent by another person, email or message.</strong></p>
      <p>This is not your email sign-in verification code. Never enter an API key, password or sign-in code here.</p>
      <form method="post" action="/manage-companies/verify-connection">
        <input type="hidden" name="csrfToken" value="${escapeHtml(options.connectionVerificationCsrf)}">
        <label for="connection-challenge">AI connection challenge</label>
        <input id="connection-challenge" name="challenge" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="87" required>
        <button class="btn-primary" type="submit">Verify connection</button>
      </form>
    </section>` : ""}
    <section>
      <h3 class="section-title">${oauth ? options.companies.length ? "Step 1 — Companies connected ✓" : "Step 1 — Connect your companies" : "Connected companies"}</h3>
      ${oauth && !options.companies.length ? "<p>Choose which Big Red Cloud companies RED can securely access.</p>" : ""}
      ${oauth ? "<p>Your Big Red Cloud API keys are sent directly to RED, stored encrypted, and never shared with your AI assistant. Never paste API keys into chat.</p>" : ""}
      ${partial?.connected.length ? `<p role="status">${partial.connected.length} ${partial.connected.length === 1 ? "company connected" : "companies connected"} successfully.</p>` : ""}
      ${!oauth && partial?.connected.length ? reconnectHelp : ""}
      ${connected}
      ${pending}
      ${partial?.failed.length ? `<div class="error-message"><p>${escapeHtml(options.failureHint ?? "These companies could not be connected. Big Red Cloud did not accept their API keys. Check each company name and API key, then add them again below.")}</p>
        <ul class="company-list failed-list">${partial.failed.map(name => `<li>${escapeHtml(name)}</li>`).join("")}</ul></div>` : ""}
      ${partial?.conflicts?.length ? `<div class="error-message"><p>These connections changed. Review your companies and submit again.</p>
        <ul>${partial.conflicts.map(name => `<li>${escapeHtml(name)}</li>`).join("")}</ul></div>` : ""}
    </section>
    ${showAuthorize ? authorizeStep : ""}
    ${oauth && showAuthorize ? `<details><summary>Add or update companies</summary>` : ""}
    ${oauth ? "" : `<details class="additional-companies">
      <summary>Add or reconnect companies</summary>
      ${partial?.connected.length ? "" : reconnectHelp}`}
    <form method="post" action="/manage-companies/companies" enctype="multipart/form-data"${oauth ? "" : ' id="additional-company-form"'}>
      <input type="hidden" name="csrfToken" value="${escapeHtml(options.companyCsrfToken ?? oauth?.companyToken ?? options.csrfToken)}">
      <div class="trust-notes">
        ${oauth ? "" : '<div class="trust-note"><strong>Your credentials stay private.</strong> API keys are submitted directly to RED and stored encrypted. They are never shared with your AI assistant. Never paste API keys into chat.</div>'}
        <div class="trust-note info-note"><strong>Connect up to five companies at a time.</strong> Companies already linked stay linked. If you upload a CSV, it is used instead of the manual entries.</div>
      </div>
      <div class="connect-layout">
        <div class="section">
          <p class="section-title">Manual connection</p>
          <p class="section-hint">Enter each company name and its Big Red Cloud API key.</p>
          ${manageCompanyRows}
          <button class="btn-secondary" type="button" id="add-company" hidden>+ Add another company</button>
        </div>
        <div class="divider connect-divider">or</div>
        <div class="section">
          <p class="section-title">Upload companies from CSV</p>
          <p class="section-hint">Use the format below, with up to five companies. Maximum file size: 1 MB.</p>
          <div class="csv-example">companyName,apiKey
Company A,xxxxxxxx
Company B,xxxxxxxx</div>
          <label for="companyFile">CSV file</label>
          <input id="companyFile" name="companyFile" type="file" accept=".csv,text/csv">
        </div>
      </div>
      ${oauth ? "" : '<p id="additional-company-error" class="error-message" role="alert" tabindex="-1" hidden>Enter a company name and API key, or choose a CSV file to connect companies.</p>'}
      ${connectionWarning}
      <button class="${showAuthorize ? "btn-secondary" : "btn-primary"}" type="submit">${button}</button>
    </form>
    ${!oauth || showAuthorize ? "</details>" : ""}
    ${oauth ? `<form method="post" action="/manage-companies/authorize">
      <input type="hidden" name="oauthCsrf" value="${escapeHtml(oauth.cancelToken)}">
      <input type="hidden" name="decision" value="cancel">
      <button class="btn-secondary" type="submit">Cancel authorization</button>
    </form>` : '<div class="next-step">When you’re finished, return to your AI assistant.</div>'}
  </div>`, manageCompanyScript);
}

export function renderApprovalResultsPage(options: { connected: string[]; failed: string[]; continueToken: string; clientHost: string; csrfToken?: string; connectionVerification?: boolean }): string {
  const list = (names: string[], kind = "") => `<ul class="company-list${kind}">${names.map(name => `<li><strong>${escapeHtml(name)}</strong></li>`).join("")}</ul>`;
  return pageShell("Review company connection — Red", brandBar(), `<div class="card">
    <h2>Some companies could not be connected</h2>
    <p>These companies could not be connected:</p>
    ${list(options.failed, " failed-list")}
    <h3>Connected to your account</h3>
    ${list(options.connected)}
    <p>These companies stay connected to your account even if you leave this page. ${options.connectionVerification ? "Your AI assistant cannot access company data until you click Continue and verify the AI connection." : "Your AI assistant is not authorized by this request until you click Continue."}</p>
    <p>Continue to <strong>${escapeHtml(options.clientHost)}</strong> when you are ready.</p>
    <form method="post" action="/manage-companies/authorize">
      <input type="hidden" name="oauthCsrf" value="${escapeHtml(options.continueToken)}">
      <input type="hidden" name="decision" value="continue">
      <button class="btn-primary" type="submit">Continue</button>
    </form>
    ${options.csrfToken ? switchAccountForm(options.csrfToken, true) : ""}
  </div>`);
}

export function renderApprovalFailurePage(failed: string[]): string {
  const list = `<ul class="company-list failed-list">${failed.map(name => `<li><strong>${escapeHtml(name)}</strong></li>`).join("")}</ul>`;
  return pageShell("Companies could not be connected — Red", brandBar(), `<div class="card">
    <h2>Companies could not be connected</h2>
    <p class="error-message" role="alert">RED could not connect these companies. Nothing was saved. Check the company details and start again from your AI assistant.</p>
    ${list}
  </div>`);
}

export function renderManageConfirmPage(options: { csrfToken: string; companyName: string; confirmation: string }): string {
  const name = escapeHtml(options.companyName);
  return pageShell("Disconnect company — Red", brandBar(), `<div class="card">
    <h2>Disconnect ${name}?</h2>
    <p class="lead">RED will no longer be able to access ${name}.</p>
    <form method="post" action="/manage-companies/disconnect">
      <input type="hidden" name="csrfToken" value="${escapeHtml(options.csrfToken)}">
      <input type="hidden" name="companyName" value="${name}">
      <input type="hidden" name="confirm" value="yes">
      <input type="hidden" name="confirmation" value="${escapeHtml(options.confirmation)}">
      <p><a href="/manage-companies">Cancel</a></p>
      <button class="btn-primary" type="submit">Disconnect ${name}</button>
    </form>
  </div>`);
}

/** A correctable problem with submitted companies: nothing was saved and the connection can continue. */
export function renderManageInputErrorPage(message: string): string {
  return pageShell("Check your companies — Red", brandBar(), `<div class="card">
    <div class="status-icon warning" aria-hidden="true">!</div>
    <h2>Check your company details</h2>
    <p class="error-message" role="alert">${escapeHtml(message)}</p>
    <p>Nothing was saved. Your connection is still in progress.</p>
    <p><a class="btn-primary" href="/manage-companies">Back to your companies</a></p>
  </div>`);
}

export function renderManageErrorPage(message = "Sign in with the Microsoft account you use in Copilot. Open the company management page again if this session has expired."): string {
  return pageShell("Company management — Red", brandBar(), `<div class="card">
    <div class="status-icon error" aria-hidden="true">✕</div>
    <h2>Company management was not completed</h2>
    <p class="error-message" role="alert">${escapeHtml(message)}</p>
    <div class="next-step">Return to your AI assistant and retry your request.</div>
  </div>`);
}


export type NormalManagementView = {
  kind: "pending" | "success";
  token: string;
  csrf: string;
  companies: string[];
  notice?: string;
};

function normalManagementFields(view: NormalManagementView): string {
  return `<input type="hidden" name="normalContextKind" value="${view.kind}">
    <input type="hidden" name="normalContext" value="${escapeHtml(view.token)}">
    <input type="hidden" name="normalCsrf" value="${escapeHtml(view.csrf)}">`;
}

const normalManagementStyles = `<style>
.normal-companies li::before { content: none; }
.normal-companies li { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
.normal-companies .normal-company-name { flex: 1; min-width: 120px; overflow-wrap: anywhere; }
.normal-companies form { margin-left: auto; }
.normal-companies .btn-secondary { margin: 0; width: auto; padding: 6px 12px; }
.normal-add { margin: 20px 0; }
.normal-add summary { cursor: pointer; color: ${BRC_RED}; font-weight: 600; padding: 12px; border: 1px solid ${BRC_RED}; border-radius: 10px; }
.normal-add[open] summary { margin-bottom: 20px; }
.normal-add summary:focus-visible { outline: 3px solid ${BRC_RED}; outline-offset: 3px; }
</style>`;

function normalCompanyList(view: NormalManagementView): string {
  return `<section aria-labelledby="normal-connected-heading">
    <h2 id="normal-connected-heading">Connected companies</h2>
    ${view.notice ? `<p class="error-message" role="status">${escapeHtml(view.notice)}</p>` : ""}
    ${view.companies.length ? `<ul class="company-list normal-companies">${view.companies.map(name => `<li>
      <span class="normal-company-name"><span aria-hidden="true">✓</span> ${escapeHtml(name)}</span>
      <form method="post" action="/connect/companies/disconnect">
        ${normalManagementFields(view)}
        <input type="hidden" name="companyName" value="${escapeHtml(name)}">
        <button class="btn-secondary" type="submit" aria-label="Disconnect ${escapeHtml(name)}">Disconnect</button>
      </form></li>`).join("")}</ul>` : '<p>No companies are connected. Add a company before confirming the code in chat.</p>'}
  </section>`;
}

function normalCompanyForm(code: string, clientId: string, management?: NormalManagementView): string {
  const sessionDuration = formatCredentialTtlForUser();
  return `        <form method="POST" action="${management?.kind === "success" ? "/connect/companies" : "/connect"}" enctype="multipart/form-data">
          ${management ? normalManagementFields(management) : ""}
          <input type="hidden" name="code" value="${escapeHtml(code)}" />
          <input type="hidden" name="${TELEMETRY_CLIENT_ID_FORM_FIELD}" value="${clientId}" />
          <div class="trust-notes">
            <div class="trust-note">
              <strong>Your credentials stay private.</strong> API keys are submitted directly to the Red server, stored only for this session (${sessionDuration}), and are never shown in chat.
            </div>
            <div class="trust-note">
              <strong>File upload preferred:</strong> Connect a single company via the form or upload a CSV for several at once. If you upload a file, the form is ignored.
            </div>
          </div>

          <div class="connect-layout">
          <div class="section">
            <p class="section-title">Connect one company</p>
            <p class="section-hint">Enter a company name and its Big Red Cloud API key.</p>

            <label for="companyName">Company name</label>
            <input
              id="companyName"
              name="companyName"
              type="text"
              autocomplete="organization"
              placeholder="e.g. Company A"
            />

            <label for="apiKey">Big Red Cloud API key</label>
            <input
              id="apiKey"
              name="apiKey"
              type="password"
              autocomplete="off"
              placeholder="Enter your API key"
            />
          </div>

          <div class="divider connect-divider">or</div>

          <div class="section">
            <p class="section-title">Connect multiple companies</p>
            <p class="section-hint">Upload a CSV file with one company per row.</p>

            <div class="csv-example">companyName,apiKey
Company A,xxxxxxxx
Company B,xxxxxxxx</div>

            <label for="companyFile">CSV file</label>
            <input
              id="companyFile"
              name="companyFile"
              type="file"
              accept=".csv,text/csv"
            />
          </div>
          </div>

          <button type="submit" class="btn-primary">Connect companies</button>
        </form>`;
}

export function renderNormalDisconnectConfirmation(view: NormalManagementView, companyName: string): string {
  const back = view.kind === "success" ? `/connect/success/${encodeURIComponent(view.token)}` : `/connect?code=${encodeURIComponent(view.token)}`;
  return pageShell("Disconnect company — Red", brandBar(), `<div class="card">
    <h2>Disconnect ${escapeHtml(companyName)}?</h2>
    <p>RED will no longer be able to access this company through this connection. Other companies will stay connected.</p>
    <form method="post" action="/connect/companies/disconnect">
      ${normalManagementFields(view)}
      <input type="hidden" name="companyName" value="${escapeHtml(companyName)}">
      <input type="hidden" name="confirm" value="yes">
      <a href="${escapeHtml(back)}">Cancel</a>
      <button type="submit" class="btn-primary">Disconnect ${escapeHtml(companyName)}</button>
    </form>
  </div>`, "", { noReferrer: true });
}
