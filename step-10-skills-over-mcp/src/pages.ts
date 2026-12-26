import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { AuthInstance } from "./auth";
import { requireAuthSecret } from "./auth";
import {
  acceptInvitationForVerifiedUser,
  getPendingInvitation,
  getUserOrganizations,
} from "./tenant";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

function renderShell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom Sales MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
    body { margin: 0; padding: 2rem 1rem; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 460px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 1.75rem; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; color: #f8fafc; }
    p.sub { margin: 0 0 1.25rem; color: #94a3b8; font-size: 0.92rem; line-height: 1.45; }
    label { display: block; font-size: 0.85rem; font-weight: 600; margin: 0.85rem 0 0.35rem; color: #cbd5e1; }
    input { width: 100%; box-sizing: border-box; padding: 0.6rem 0.75rem; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
    button { width: 100%; margin-top: 1rem; padding: 0.7rem 1rem; border-radius: 8px; border: none; font-weight: 600; font-size: 0.95rem; cursor: pointer; background: #2563eb; color: #fff; }
    button:hover { background: #1d4ed8; }
    button.secondary { background: #334155; color: #e2e8f0; }
    button.secondary:hover { background: #475569; }
    button.danger { background: #dc2626; }
    button.danger:hover { background: #b91c1c; }
    .tabs { display: flex; gap: 0.5rem; margin-bottom: 1rem; }
    .tabs button { margin-top: 0; flex: 1; }
    .tabs button[aria-selected="false"] { background: #0f172a; border: 1px solid #334155; color: #94a3b8; }
    .error { margin-top: 0.85rem; padding: 0.65rem 0.75rem; border-radius: 8px; background: rgba(220,38,38,0.18); border: 1px solid #ef4444; color: #fecaca; font-size: 0.88rem; display: none; }
    .error.visible { display: block; }
    .box { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 0.85rem 1rem; margin: 0.9rem 0; font-size: 0.9rem; }
    .badge { display: inline-block; padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.75rem; font-weight: 600; background: #1d4ed8; color: #dbeafe; margin-left: 0.4rem; }
    .org-item { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; padding: 0.75rem; border: 1px solid #334155; border-radius: 8px; margin-top: 0.65rem; background: #0f172a; }
    .org-item button { width: auto; margin-top: 0; padding: 0.45rem 0.9rem; }
    ul.scopes { margin: 0.5rem 0 0; padding-left: 1.25rem; color: #cbd5e1; }
    a { color: #60a5fa; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <main class="card">
    ${body}
  </main>
</body>
</html>`;
}

async function verifySignedQueryIfPresent(
  requestUrl: URL,
  env: Env,
): Promise<{ rawQuery: string; valid: boolean }> {
  const rawQuery = requestUrl.search.startsWith("?")
    ? requestUrl.search.slice(1)
    : "";
  if (!requestUrl.searchParams.has("sig")) {
    return { rawQuery, valid: true };
  }
  const secret = requireAuthSecret(env);
  const valid = await verifyOAuthQueryParams(rawQuery, secret);
  return { rawQuery, valid };
}

function invalidRequestPage(message: string): Response {
  return htmlResponse(
    renderShell(
      "Authorization Error",
      `<h1>Authorization request invalid</h1>
       <p class="sub">${escapeHtml(message)}</p>
       <p class="sub">Return to your MCP client and restart the connection flow.</p>`,
    ),
    400,
  );
}

export async function handleLoginPage(
  request: Request,
  env: Env,
  auth: AuthInstance,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const { rawQuery, valid } = await verifySignedQueryIfPresent(url, env);
  if (!valid) {
    return invalidRequestPage(
      "The OAuth authorization signature is invalid or expired.",
    );
  }

  const session = await auth.api
    .getSession({ headers: request.headers })
    .catch(() => null);
  const hasOAuthQuery = url.searchParams.has("sig");
  const isDirectSignedIn = Boolean(session && !hasOAuthQuery);

  let signedInSection = "";
  if (session) {
    const memberships = await getUserOrganizations(env.AUTH_DB, session.user.id);
    const activeOrgId =
      typeof session.session.activeOrganizationId === "string"
        ? session.session.activeOrganizationId
        : null;
    const activeOrg =
      memberships.find((m) => m.organizationId === activeOrgId) ??
      (memberships.length === 1 ? memberships[0] : null);
    const mcpEndpoint = `${url.origin}/mcp`;

    if (isDirectSignedIn) {
      const companyHtml = activeOrg
        ? `<div style="margin-top:0.45rem;"><strong>Company:</strong> ${escapeHtml(activeOrg.name)} <span class="badge">${escapeHtml(activeOrg.role)}</span></div>`
        : `<div style="margin-top:0.45rem;"><strong>Company:</strong> <a href="/select-organization">Select your active company</a></div>`;
      const switchOrgLink =
        memberships.length > 1
          ? `<div style="margin-top:0.45rem;"><a href="/select-organization">Switch company</a></div>`
          : "";

      signedInSection = `<h1>Signed in</h1>
        <p class="sub">Your Stockroom Sales MCP account session is active. Connect this server in Claude or ChatGPT using the MCP endpoint below.</p>
        <div class="box">
          <div><strong>User:</strong> ${escapeHtml(session.user.name)} (${escapeHtml(session.user.email)})</div>
          ${companyHtml}
          <div style="margin-top:0.45rem;word-break:break-all;"><strong>MCP URL:</strong> <code>${escapeHtml(mcpEndpoint)}</code></div>
          ${switchOrgLink}
        </div>
        <button type="button" class="secondary" id="signout-btn">Sign out</button>`;
    } else {
      const orgSummary = activeOrg
        ? `<div style="margin-top:0.35rem;"><strong>Company:</strong> ${escapeHtml(activeOrg.name)} <span class="badge">${escapeHtml(activeOrg.role)}</span></div>`
        : "";
      signedInSection = `<div class="box">
          <div>Signed in as <strong>${escapeHtml(session.user.name)}</strong> (${escapeHtml(session.user.email)})</div>
          ${orgSummary}
        </div>
        <button type="button" class="secondary" id="signout-btn">Sign out</button>`;
    }
  }

  const authFormsSection = isDirectSignedIn
    ? ""
    : `<h1>Stockroom Sales MCP</h1>
     <p class="sub">${
       hasOAuthQuery
         ? "Sign in or create an account to authorize your MCP client."
         : "Sign in or manage your Stockroom Sales account."
     }</p>
     ${signedInSection}
     <div class="tabs" role="tablist">
       <button type="button" id="tab-signin" aria-selected="true">Sign in</button>
       <button type="button" id="tab-signup" aria-selected="false">Create account</button>
     </div>
     <form id="signin-form">
       <label for="signin-email">Email</label>
       <input id="signin-email" name="email" type="email" autocomplete="email" required />
       <label for="signin-password">Password</label>
       <input id="signin-password" name="password" type="password" autocomplete="current-password" required />
       <button type="submit" id="signin-submit">Sign in</button>
     </form>
     <form id="signup-form" class="hidden">
       <label for="signup-name">Full name</label>
       <input id="signup-name" name="name" type="text" autocomplete="name" required />
       <label for="signup-email">Email</label>
       <input id="signup-email" name="email" type="email" autocomplete="email" required />
       <label for="signup-password">Password (min 8 chars)</label>
       <input id="signup-password" name="password" type="password" autocomplete="new-password" minlength="8" required />
       <button type="submit" id="signup-submit">Create account</button>
     </form>`;

  const html = renderShell(
    isDirectSignedIn ? "Signed In" : "Sign In",
    `${isDirectSignedIn ? signedInSection : authFormsSection}
     <div id="error-box" class="error" role="alert"></div>
     <script>
       const oauthQuery = ${safeJsonForScript(hasOAuthQuery ? rawQuery : "")};
       const tabSignIn = document.getElementById("tab-signin");
       const tabSignUp = document.getElementById("tab-signup");
       const signInForm = document.getElementById("signin-form");
       const signUpForm = document.getElementById("signup-form");
       const signInSubmit = document.getElementById("signin-submit");
       const signUpSubmit = document.getElementById("signup-submit");
       const errorBox = document.getElementById("error-box");

       function showError(msg) {
         errorBox.textContent = msg;
         errorBox.classList.add("visible");
       }

       function clearError() {
         errorBox.textContent = "";
         errorBox.classList.remove("visible");
       }

       if (tabSignIn && tabSignUp && signInForm && signUpForm) {
         tabSignIn.addEventListener("click", () => {
           clearError();
           tabSignIn.setAttribute("aria-selected", "true");
           tabSignUp.setAttribute("aria-selected", "false");
           signInForm.classList.remove("hidden");
           signUpForm.classList.add("hidden");
         });

         tabSignUp.addEventListener("click", () => {
           clearError();
           tabSignUp.setAttribute("aria-selected", "true");
           tabSignIn.setAttribute("aria-selected", "false");
           signUpForm.classList.remove("hidden");
           signInForm.classList.add("hidden");
         });
       }

       async function submitAuth(endpoint, payload, submitBtn, loadingLabel) {
         clearError();
         const originalLabel = submitBtn ? submitBtn.textContent : "";
         if (submitBtn) {
           submitBtn.disabled = true;
           submitBtn.textContent = loadingLabel;
         }

         try {
           if (oauthQuery) payload.oauth_query = oauthQuery;
           const res = await fetch(endpoint, {
             method: "POST",
             headers: { "Content-Type": "application/json", "Accept": "application/json" },
             body: JSON.stringify(payload),
           });
           const rawBody = await res.text();
           let data = {};
           try {
             data = rawBody ? JSON.parse(rawBody) : {};
           } catch {
             data = {};
           }

           if (!res.ok) {
             showError(
               data.message ||
               data.error_description ||
               (rawBody && rawBody.length < 200 ? rawBody : "") ||
               ("Authentication failed (HTTP " + res.status + ").")
             );
             return;
           }

           if (res.redirected && res.url) {
             window.location.assign(res.url);
             return;
           }
           if (data.url) {
             window.location.assign(data.url);
             return;
           }
           window.location.reload();
         } catch {
           showError("Network error while signing in. Please try again.");
         } finally {
           if (submitBtn) {
             submitBtn.disabled = false;
             submitBtn.textContent = originalLabel;
           }
         }
       }

       if (signInForm) {
         signInForm.addEventListener("submit", (e) => {
           e.preventDefault();
           submitAuth(
             "/api/auth/sign-in/email",
             {
               email: document.getElementById("signin-email").value.trim(),
               password: document.getElementById("signin-password").value,
             },
             signInSubmit,
             "Signing in..."
           );
         });
       }

       if (signUpForm) {
         signUpForm.addEventListener("submit", (e) => {
           e.preventDefault();
           submitAuth(
             "/api/auth/sign-up/email",
             {
               name: document.getElementById("signup-name").value.trim(),
               email: document.getElementById("signup-email").value.trim(),
               password: document.getElementById("signup-password").value,
             },
             signUpSubmit,
             "Creating account..."
           );
         });
       }

       const signOutBtn = document.getElementById("signout-btn");
       if (signOutBtn) {
         signOutBtn.addEventListener("click", async () => {
           signOutBtn.disabled = true;
           signOutBtn.textContent = "Signing out...";
           try {
             const res = await fetch("/api/auth/sign-out", {
               method: "POST",
               headers: { "Content-Type": "application/json" },
               body: "{}",
             });
             if (!res.ok) {
               showError("Failed to sign out (HTTP " + res.status + ").");
               signOutBtn.disabled = false;
               signOutBtn.textContent = "Sign out";
               return;
             }
             window.location.reload();
           } catch {
             showError("Network error while signing out. Please try again.");
             signOutBtn.disabled = false;
             signOutBtn.textContent = "Sign out";
           }
         });
       }
     </script>`,
  );

  return htmlResponse(html);
}

export async function handleSelectOrganizationPage(
  request: Request,
  env: Env,
  auth: AuthInstance,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const { rawQuery, valid } = await verifySignedQueryIfPresent(url, env);
  if (!valid) {
    return invalidRequestPage(
      "The OAuth authorization signature is invalid or expired.",
    );
  }

  const session = await auth.api
    .getSession({ headers: request.headers })
    .catch(() => null);
  if (!session) {
    return Response.redirect(
      new URL(`/login${url.search}`, url.origin).toString(),
      302,
    );
  }

  const memberships = await getUserOrganizations(env.AUTH_DB, session.user.id);
  const hasOAuthQuery = url.searchParams.has("sig");

  const itemsHtml = memberships.length
    ? memberships
        .map(
          (org) => `<div class="org-item">
            <div>
              <strong>${escapeHtml(org.name)}</strong>
              <span class="badge">${escapeHtml(org.role)}</span>
              <div style="font-size:0.8rem;color:#94a3b8;">${escapeHtml(org.slug)}</div>
            </div>
            <button type="button" data-org-id="${escapeHtml(org.organizationId)}">Select</button>
          </div>`,
        )
        .join("")
    : `<div class="box">You do not belong to any company yet.</div>`;

  const html = renderShell(
    "Select Company",
    `<h1>Choose a Company</h1>
     <p class="sub">Signed in as <strong>${escapeHtml(session.user.name)}</strong>. Select which company this MCP connection should access.</p>
     <div id="org-list">${itemsHtml}</div>
     <div id="error-box" class="error" role="alert"></div>
     <script>
       const oauthQuery = ${safeJsonForScript(hasOAuthQuery ? rawQuery : "")};
       const errorBox = document.getElementById("error-box");
       function showError(msg) {
         errorBox.textContent = msg;
         errorBox.classList.add("visible");
       }

       document.querySelectorAll("[data-org-id]").forEach((btn) => {
         btn.addEventListener("click", async () => {
           const organizationId = btn.getAttribute("data-org-id");
           const setRes = await fetch("/api/auth/organization/set-active", {
             method: "POST",
             headers: { "Content-Type": "application/json", "Accept": "application/json" },
             body: JSON.stringify({ organizationId }),
           });
           if (!setRes.ok) {
             const err = await setRes.json().catch(() => ({}));
             showError(err.message || "Failed to select company.");
             return;
           }

           if (oauthQuery) {
             const contRes = await fetch("/api/auth/oauth2/continue", {
               method: "POST",
               headers: { "Content-Type": "application/json", "Accept": "application/json" },
               body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
             });
             const contData = await contRes.json().catch(() => ({}));
             if (!contRes.ok) {
               showError(contData.message || contData.error_description || "Failed to continue authorization.");
               return;
             }
             if (contData.url) {
               window.location.assign(contData.url);
               return;
             }
           }

           window.location.assign("/login");
         });
       });
     </script>`,
  );

  return htmlResponse(html);
}

export async function handleConsentPage(
  request: Request,
  env: Env,
  auth: AuthInstance,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const { rawQuery, valid } = await verifySignedQueryIfPresent(url, env);
  if (!valid || !url.searchParams.has("sig")) {
    return invalidRequestPage(
      "Missing or invalid OAuth consent request parameters.",
    );
  }

  const session = await auth.api
    .getSession({ headers: request.headers })
    .catch(() => null);
  if (!session) {
    return Response.redirect(
      new URL(`/login${url.search}`, url.origin).toString(),
      302,
    );
  }

  const clientId = url.searchParams.get("client_id") ?? "";
  if (!clientId) {
    return invalidRequestPage("Missing client_id in consent request.");
  }

  const memberships = await getUserOrganizations(env.AUTH_DB, session.user.id);
  const activeOrgId =
    typeof session.session.activeOrganizationId === "string"
      ? session.session.activeOrganizationId
      : null;
  const activeOrg =
    memberships.find((m) => m.organizationId === activeOrgId) ??
    (memberships.length === 1 ? memberships[0] : null);

  if (!activeOrg) {
    return Response.redirect(
      new URL(`/select-organization${url.search}`, url.origin).toString(),
      302,
    );
  }

  const clientRow = await env.AUTH_DB.prepare(
    `SELECT name, clientId FROM oauthClient WHERE clientId = ? LIMIT 1`,
  )
    .bind(clientId)
    .first<{ name: string | null; clientId: string }>();

  const clientName = clientRow?.name?.trim() || clientId;
  const scopes = (url.searchParams.get("scope") ?? "")
    .split(" ")
    .map((s) => s.trim())
    .filter(Boolean);

  const scopesListHtml = scopes.length
    ? `<ul class="scopes">${scopes
        .map((scope) => `<li><code>${escapeHtml(scope)}</code></li>`)
        .join("")}</ul>`
    : `<p class="sub" style="margin:0.4rem 0 0;">Default access</p>`;

  const switchOrgLink =
    memberships.length > 1
      ? `<div style="margin-top:0.5rem;"><a href="/select-organization${escapeHtml(url.search)}">Switch company</a></div>`
      : "";

  const html = renderShell(
    "Authorize Application",
    `<h1>Authorize MCP Access</h1>
     <p class="sub"><strong>${escapeHtml(clientName)}</strong> is requesting access to your Stockroom Sales MCP server.</p>
     <div class="box">
       <div><strong>User:</strong> ${escapeHtml(session.user.name)} (${escapeHtml(session.user.email)})</div>
       <div style="margin-top:0.45rem;"><strong>Company:</strong> ${escapeHtml(activeOrg.name)} <span class="badge">${escapeHtml(activeOrg.role)}</span></div>
       ${switchOrgLink}
       <div style="margin-top:0.6rem;"><strong>Requested scopes:</strong>${scopesListHtml}</div>
     </div>
     <button type="button" id="approve-btn">Allow access</button>
     <button type="button" class="danger" id="deny-btn">Deny</button>
     <div id="error-box" class="error" role="alert"></div>
     <script>
       const oauthQuery = ${safeJsonForScript(rawQuery)};
       const errorBox = document.getElementById("error-box");

       async function submitConsent(accept) {
         errorBox.classList.remove("visible");
         const res = await fetch("/api/auth/oauth2/consent", {
           method: "POST",
           headers: { "Content-Type": "application/json", "Accept": "application/json" },
           body: JSON.stringify({ accept, oauth_query: oauthQuery }),
         });
         const data = await res.json().catch(() => ({}));
         if (!res.ok) {
           errorBox.textContent = data.message || data.error_description || "Consent request failed.";
           errorBox.classList.add("visible");
           return;
         }
         if (data.url) {
           window.location.assign(data.url);
         }
       }

       document.getElementById("approve-btn").addEventListener("click", () => submitConsent(true));
       document.getElementById("deny-btn").addEventListener("click", () => submitConsent(false));
     </script>`,
  );

  return htmlResponse(html);
}

/**
 * Signed-in invitation acceptance page.
 * Because this server sends no email, only a signed-in user whose verified email
 * matches the invitation email may accept it.
 */
export async function handleAcceptInvitationPage(
  request: Request,
  env: Env,
  auth: AuthInstance,
): Promise<Response> {
  const url = new URL(request.url);
  const invitationId = url.searchParams.get("id")?.trim() ?? "";

  if (!invitationId) {
    return invalidRequestPage("Missing invitation ID.");
  }

  const session = await auth.api
    .getSession({ headers: request.headers })
    .catch(() => null);
  if (!session) {
    return Response.redirect(
      new URL(`/login`, url.origin).toString(),
      302,
    );
  }

  if (request.method === "POST") {
    if (!session.user.emailVerified) {
      return htmlResponse(
        renderShell(
          "Email Verification Required",
          `<h1>Verification Required</h1>
           <p class="sub">Verify your email address before accepting a company invitation.</p>`,
        ),
        403,
      );
    }

    const result = await acceptInvitationForVerifiedUser(
      env.AUTH_DB,
      invitationId,
      session.user.id,
      session.user.email,
    );
    if (!result.accepted) {
      return htmlResponse(
        renderShell(
          "Invitation Error",
          `<h1>Cannot Accept Invitation</h1>
           <p class="sub">${escapeHtml(result.message)}</p>`,
        ),
        result.status,
      );
    }

    return htmlResponse(
      renderShell(
        "Invitation Accepted",
        `<h1>Joined Company</h1>
         <p class="sub">You joined the company with role <span class="badge">${escapeHtml(result.role)}</span>.</p>
         <p class="sub">Reconnect your MCP client to select this company during sign-in.</p>
         <a href="/login">Back to account</a>`,
      ),
      200,
    );
  }

  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const invitation = await getPendingInvitation(env.AUTH_DB, invitationId);
  if (!invitation || invitation.status !== "pending") {
    return htmlResponse(
      renderShell(
        "Invitation Not Found",
        `<h1>Invitation Unavailable</h1>
         <p class="sub">This invitation was not found or is no longer pending.</p>`,
      ),
      404,
    );
  }

  const emailMatches =
    invitation.email.trim().toLowerCase() ===
    session.user.email.trim().toLowerCase();
  if (!emailMatches) {
    return htmlResponse(
      renderShell(
        "Invitation Access Denied",
        `<h1>Cannot View Invitation</h1>
         <p class="sub">This invitation was issued for a different email address. Sign in with the invited email address to view or accept it.</p>`,
      ),
      403,
    );
  }

  const canAccept = Boolean(session.user.emailVerified);

  const html = renderShell(
    "Accept Invitation",
    `<h1>Company Invitation</h1>
     <div class="box">
       <div><strong>Company:</strong> ${escapeHtml(invitation.organizationName)}</div>
       <div style="margin-top:0.4rem;"><strong>Role:</strong> <span class="badge">${escapeHtml(invitation.role || "member")}</span></div>
       <div style="margin-top:0.4rem;"><strong>Invited email:</strong> ${escapeHtml(invitation.email)}</div>
       <div style="margin-top:0.4rem;"><strong>Signed in as:</strong> ${escapeHtml(session.user.email)}</div>
     </div>
     ${
       canAccept
         ? `<form method="POST" action="/accept-invitation?id=${encodeURIComponent(invitation.id)}">
              <button type="submit">Accept invitation</button>
            </form>`
         : `<p class="sub">Your email address must be verified before accepting this invitation.</p>`
     }`,
  );

  return htmlResponse(html);
}
