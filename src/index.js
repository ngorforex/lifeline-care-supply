const SESSION_SECONDS = 60 * 60 * 24 * 14;
const PASSWORD_ITERATIONS = 100000;
// Merchant dashboard screenshot confirmed "I pay — charge fees to my wallet" on 2026-11-27.
// ObPay account mode charges fees to the merchant wallet and sends the full entered amount.
const OBPAY_PAYOUTS_ENABLED = true;
const OBPAY_PAYOUT_FEE_MODE = "account";
const OBPAY_PAYOUT_FEE_MODE_CONFIRMED = true;
const encoder = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers }
  });
}
function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function base64ToBytes(value) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}
function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
function randomToken(size = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function sha256(value) {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: PASSWORD_ITERATIONS,
    hash: "SHA-256"
  }, key, 256);
  return bytesToBase64(new Uint8Array(bits));
}
async function yoolaVerify(env, endpoint, payload) {
  if (typeof env.YOOLA_SMS_KEY !== "string" || env.YOOLA_SMS_KEY.length < 16) {
    throw new Error("Yoola SMS is not configured.");
  }
  const response = await fetch("https://yoolasms.com/api/v1/" + endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ ...payload, api_key: env.YOOLA_SMS_KEY })
  });
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch {
    throw new Error("Yoola SMS returned an unreadable response.");
  }
  if (!response.ok || data.status !== "success") {
    throw new Error("Yoola SMS verification request failed.");
  }
  return data;
}
function normalizeUgandaPhone(value) {
  if (typeof value !== "string") return null;
  const phone = value.trim().replace(/[\s()-]/g, "");
  if (/^07[0-9]{8}$/.test(phone)) return "+256" + phone.slice(1);
  if (/^\+2567[0-9]{8}$/.test(phone)) return phone;
  return null;
}
function validPhone(value) {
  return typeof value === "string" && /^\+2567[0-9]{8}$/.test(value);
}
function validName(value, optional = false) {
  if (optional && (value === undefined || value === null || value === "")) return true;
  return typeof value === "string" && value.trim().length >= 1 && value.trim().length <= 80 && !/[<>]/.test(value);
}
function userPasswordValid(value) {
  return typeof value === "string" && value.length >= 6 && value.length <= 128;
}
function passwordValid(value) {
  return typeof value === "string" && value.length >= 12 && value.length <= 128 &&
    /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);
}
function cookieValue(request, name) {
  const header = request.headers.get("Cookie") || "";
  const match = header.split(";").map(x => x.trim()).find(x => x.startsWith(name + "="));
  return match ? match.slice(name.length + 1) : null;
}
function cookie(token, maxAge = SESSION_SECONDS) {
  return `lcs_session=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
function checkOrigin(request, url) {
  const origin = request.headers.get("Origin");
  // Browser state-changing API requests must prove same-origin. GET/HEAD remain
  // usable by ordinary navigation and health checks; ObPay webhooks are dispatched
  // separately and authenticated with their provider signature.
  if (request.method === "GET" || request.method === "HEAD") return !origin || origin === url.origin;
  return origin === url.origin;
}
async function rateLimit(env, key, maxAttempts, windowSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(`
    INSERT INTO auth_rate_limits (rate_key, window_started_at, attempts, updated_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT(rate_key) DO UPDATE SET
      attempts = CASE WHEN auth_rate_limits.window_started_at <= ? THEN 1 ELSE auth_rate_limits.attempts + 1 END,
      window_started_at = CASE WHEN auth_rate_limits.window_started_at <= ? THEN ? ELSE auth_rate_limits.window_started_at END,
      updated_at = excluded.updated_at
    RETURNING attempts
  `).bind(key, now, now, now - windowSeconds, now - windowSeconds, now).first();
  return (row?.attempts || 0) <= maxAttempts;
}
async function createSession(env, userId) {
  const token = randomToken(32);
  const tokenHash = await sha256(token);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + SESSION_SECONDS * 1000).toISOString();
  await env.DB.prepare(`
    INSERT INTO auth_sessions (id, user_id, admin_user_id, token_hash, expires_at, created_at, last_seen_at)
    VALUES (?, ?, NULL, ?, ?, ?, ?)
  `).bind(id, userId, tokenHash, expires, now, now).run();
  return token;
}
async function createAdminSession(env, adminId) {
  const token = randomToken(32);
  const tokenHash = await sha256(token);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + SESSION_SECONDS * 1000).toISOString();
  await env.DB.prepare(`
    INSERT INTO auth_sessions (id, user_id, admin_user_id, token_hash, expires_at, created_at, last_seen_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?)
  `).bind(id, adminId, tokenHash, expires, now, now).run();
  return token;
}
async function grantWelcomeBonus(env, userId) {
  const setting = await env.DB.prepare("SELECT setting_value FROM platform_settings WHERE setting_key = ? LIMIT 1")
    .bind("welcome_bonus_ugx").first();
  const amount = Number(setting?.setting_value);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Welcome bonus setting is missing or invalid.");
  const now = new Date().toISOString();
  const walletId = "wallet-" + userId;
  const transactionId = "welcome-bonus-" + userId;
  const reference = "WB-" + userId;
  const idempotencyKey = "welcome_bonus:" + userId;
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts (id, owner_user_id, account_code, currency, account_name, created_at) VALUES (?, ?, 'WALLET_AVAILABLE', 'UGX', 'Available wallet balance', ?)")
      .bind(walletId, userId, now),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts (id, owner_user_id, account_code, currency, account_name, created_at) VALUES ('platform-welcome-bonus-expense', NULL, 'PLATFORM_WELCOME_BONUS_EXPENSE', 'UGX', 'Welcome bonus expense', ?)")
      .bind(now),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_transactions (id, reference, idempotency_key, transaction_type, status, currency, related_entity_type, related_entity_id, description, created_by_user_id, posted_at, created_at) VALUES (?, ?, ?, 'welcome_bonus', 'posted', 'UGX', 'user', ?, 'Registration bonus credited upon successful account creation', ?, ?, ?)")
      .bind(transactionId, reference, idempotencyKey, userId, userId, now, now),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_entries (id, transaction_id, account_id, side, amount_minor, currency, created_at) VALUES (?, ?, 'platform-welcome-bonus-expense', 'debit', ?, 'UGX', ?)")
      .bind("welcome-bonus-debit-" + userId, transactionId, amount, now),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_entries (id, transaction_id, account_id, side, amount_minor, currency, created_at) VALUES (?, ?, ?, 'credit', ?, 'UGX', ?)")
      .bind("welcome-bonus-credit-" + userId, transactionId, walletId, amount, now),
    env.DB.prepare("INSERT OR IGNORE INTO audit_logs (id, actor_user_id, action, entity_type, entity_id, metadata, created_at) VALUES (?, ?, 'investor.welcome_bonus_credited', 'user', ?, ?, ?)")
      .bind("welcome-bonus-audit-" + userId, userId, userId, JSON.stringify({ amountUGX: amount, trigger: "first_successful_login" }), now)
  ]);
}
async function grantDailyCheckIn(env,userId) {
  const setting=await env.DB.prepare("SELECT setting_value FROM platform_settings WHERE setting_key=? LIMIT 1").bind("daily_checkin_bonus_ugx").first();
  const amount=Number(setting?.setting_value);
  if(!Number.isSafeInteger(amount)||amount<=0)throw new Error("Daily check-in bonus setting is missing or invalid.");
  const now=new Date(),date=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kampala",year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
  const createdAt=now.toISOString(),walletId="wallet-"+userId,transactionId="daily-checkin-"+userId+"-"+date,reference="DC-"+userId+"-"+date;
  const existing=await env.DB.prepare("SELECT amount_minor FROM daily_checkins WHERE user_id=? AND checkin_date=? LIMIT 1").bind(userId,date).first();
  if(existing)return {date,amount:Number(existing.amount_minor),alreadyClaimed:true};
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts(id,owner_user_id,account_code,currency,account_name,created_at) VALUES(?,?,'WALLET_AVAILABLE','UGX','Available wallet balance',?)").bind(walletId,userId,createdAt),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts(id,owner_user_id,account_code,currency,account_name,created_at) VALUES('platform-daily-checkin-expense',NULL,'PLATFORM_DAILY_CHECKIN_EXPENSE','UGX','Daily check-in bonus expense',?)").bind(createdAt),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_transactions(id,reference,idempotency_key,transaction_type,status,currency,related_entity_type,related_entity_id,description,created_by_user_id,posted_at,created_at) VALUES(?,?,?,'daily_checkin_bonus','posted','UGX','user',?,'Daily login check-in bonus',?,?,?)").bind(transactionId,reference,"daily_checkin:"+userId+":"+date,userId,userId,createdAt,createdAt),
    env.DB.prepare("INSERT OR IGNORE INTO daily_checkins(user_id,checkin_date,amount_minor,ledger_transaction_id,created_at) VALUES(?,?,?,?,?)").bind(userId,date,amount,transactionId,createdAt),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_entries(id,transaction_id,account_id,side,amount_minor,currency,created_at) VALUES(?,?, 'platform-daily-checkin-expense','debit',?,'UGX',?)").bind("daily-checkin-debit-"+userId+"-"+date,transactionId,amount,createdAt),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_entries(id,transaction_id,account_id,side,amount_minor,currency,created_at) VALUES(?,?,?,'credit',?,'UGX',?)").bind("daily-checkin-credit-"+userId+"-"+date,transactionId,walletId,amount,createdAt)
  ]);
  return {date,amount,alreadyClaimed:false};
}

async function currentAdmin(request, env) {
  const token = cookieValue(request, "lcs_session");
  if (!token) return null;
  const tokenHash = await sha256(token);
  const now = new Date().toISOString();
  const admin = await env.DB.prepare(`
    SELECT a.id, a.email, a.role
    FROM auth_sessions s
    JOIN admin_users a ON a.id = s.admin_user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
      AND s.user_id IS NULL AND a.is_active = 1
    LIMIT 1
  `).bind(tokenHash, now).first();
  if (admin) await env.DB.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ?")
    .bind(now, tokenHash).run();
  return admin || null;
}
async function currentInvestor(request, env) {
  const token = cookieValue(request, "lcs_session");
  if (!token) return null;
  const tokenHash = await sha256(token);
  const now = new Date().toISOString();
  const session = await env.DB.prepare(`
    SELECT u.id, u.phone_e164, u.status, u.phone_verified_at, u.created_at,
           p.first_name, p.middle_name, p.last_name
    FROM auth_sessions s
    JOIN users u ON u.id = s.user_id
    JOIN investor_profiles p ON p.user_id = u.id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'
      AND s.admin_user_id IS NULL
    LIMIT 1
  `).bind(tokenHash, now).first();
  if (session) {
    await env.DB.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ?")
      .bind(now, tokenHash).run();
  }
  return session || null;
}

async function setting(env, key, fallback = null) {
  const row = await env.DB.prepare("SELECT setting_value FROM platform_settings WHERE setting_key=?").bind(key).first();
  return row?.setting_value ?? fallback;
}
async function walletBalance(env, userId) {
  const row = await env.DB.prepare(`
    SELECT COALESCE(SUM(CASE WHEN e.side='credit' THEN e.amount_minor ELSE -e.amount_minor END),0) AS balance
    FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id=a.id AND e.currency=a.currency
    WHERE a.owner_user_id=? AND a.account_code='WALLET_AVAILABLE' AND a.currency='UGX'
  `).bind(userId).first();
  return Number(row?.balance || 0);
}
async function ensurePlatformAccount(env, code, name) {
  await env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts(id,owner_user_id,account_code,currency,account_name,created_at) VALUES(?,NULL,?,'UGX',?,?)")
    .bind("platform-" + code.toLowerCase().replace(/^platform_/,"").replace(/[^a-z0-9]+/g,"-"), code, name, new Date().toISOString()).run();
  return "platform-" + code.toLowerCase().replace(/^platform_/,"").replace(/[^a-z0-9]+/g,"-");
}
async function postLedger(env, {id,reference,key,type,userId,description,debitAccount,creditAccount,amount,adminId=null,requireAvailable=false}) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Invalid ledger amount.");
  const now = new Date().toISOString();
  const txId = id;
  const insertTransaction = requireAvailable
    ? env.DB.prepare("INSERT OR IGNORE INTO ledger_transactions(id,reference,idempotency_key,transaction_type,status,currency,related_entity_type,related_entity_id,description,created_by_user_id,created_by_admin_id,posted_at,created_at) SELECT ?,?,?,?,'posted','UGX','financial_event',?,?,?,NULL,?,? WHERE (SELECT COALESCE(SUM(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0) FROM ledger_entries WHERE account_id=? AND currency='UGX')>=?")
        .bind(txId,reference,key,type,reference,description,userId,now,now,debitAccount,amount)
    : env.DB.prepare("INSERT OR IGNORE INTO ledger_transactions(id,reference,idempotency_key,transaction_type,status,currency,related_entity_type,related_entity_id,description,created_by_user_id,created_by_admin_id,posted_at,created_at) VALUES(?,?,?,?,'posted','UGX','financial_event',?,?,?,?,?,?)")
        .bind(txId,reference,key,type,reference,description,userId,adminId,now,now);
  await env.DB.batch([
    insertTransaction,
    env.DB.prepare("INSERT OR IGNORE INTO ledger_entries(id,transaction_id,account_id,side,amount_minor,currency,created_at) SELECT ?,?,?, 'debit',?,'UGX',? WHERE EXISTS(SELECT 1 FROM ledger_transactions WHERE id=?)")
      .bind(txId+"-dr",txId,debitAccount,amount,now,txId),
    env.DB.prepare("INSERT OR IGNORE INTO ledger_entries(id,transaction_id,account_id,side,amount_minor,currency,created_at) SELECT ?,?,?, 'credit',?,'UGX',? WHERE EXISTS(SELECT 1 FROM ledger_transactions WHERE id=?)")
      .bind(txId+"-cr",txId,creditAccount,amount,now,txId)
  ]);
  const transaction=await env.DB.prepare("SELECT id FROM ledger_transactions WHERE id=? OR idempotency_key=? LIMIT 1").bind(txId,key).first();
  if(!transaction)throw new Error("Insufficient available wallet balance.");
  const totals = await env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN side='debit' THEN amount_minor ELSE 0 END),0) AS debit,COALESCE(SUM(CASE WHEN side='credit' THEN amount_minor ELSE 0 END),0) AS credit FROM ledger_entries WHERE transaction_id=?").bind(txId).first();
  if (Number(totals?.debit)!==Number(totals?.credit) || Number(totals?.debit)!==amount) throw new Error("Ledger transaction failed balance validation.");
  return txId;
}
async function obpay(env, path, method="GET", payload=null, allowUncertain=false) {
  if (!env.OBPAY_SECRET_KEY) throw new Error("ObPay secret key is not configured.");
  const response = await fetch("https://obpay.online/api/public/v1"+path, {
    method,
    headers: {
      "Authorization":"Bearer "+env.OBPAY_SECRET_KEY,
      "Accept":"application/json",
      ...(payload ? {"Content-Type":"application/json"} : {})
    },
    ...(payload ? {body:JSON.stringify(payload)} : {})
  });
  const raw = await response.text();
  let data={}; try { data=raw ? JSON.parse(raw) : {}; } catch { throw new Error("ObPay returned an unreadable response."); }
  // ObPay documents HTTP 202 and 409 as uncertain/duplicate collection outcomes.
  // Preserve the saved reference so the caller can look it up; never classify these as
  // a failed initiation or create a replacement collection.
  if (allowUncertain && (response.status===202 || response.status===409)) return data.data || data.result || data;
  if (!response.ok || data.success===false || data.ok===false || String(data.status||"").toLowerCase()==="error") {
    const message = data.error || data.message || data.detail || "ObPay request failed.";
    const error = new Error("ObPay HTTP "+response.status+": "+String(message).replace(/[\\r\\n\\t]+/g," ").slice(0,180));
    error.providerHttpStatus = response.status;
    error.providerCode = String(data.code || data.error_code || "").slice(0,60);
    throw error;
  }
  return data.data || data.result || data.transaction || data.payment || data;
}
function providerStatus(value) {
  const s=String(value||"").trim().toLowerCase().replace(/[_\s]+/g,".");
  if (["success","successful","completed","complete","paid","settled"].includes(s) || /(?:^|\.)success(?:ful)?$/.test(s) || /(?:^|\.)completed$/.test(s)) return "success";
  if (["failed","failure","rejected","cancelled","canceled","expired","closed"].includes(s) || /(?:^|\.)(?:failed|failure|rejected|cancelled|canceled|expired)$/.test(s)) return "failed";
  return "pending";
}
async function postDepositCredit(env, deposit, provider) {
  const rawAmount=provider.amount_minor ?? provider.amount ?? provider.transaction_amount ?? provider.paid_amount ?? provider.collected_amount;
  const rawCurrency=provider.currency ?? provider.currency_code;
  const rawReference=provider.reference ?? provider.provider_reference ?? provider.transaction_reference ?? provider.merchant_reference ?? provider.merchantReference ?? provider.order_reference;
  const rawPhone=provider.phone ?? provider.phone_number ?? provider.payer_phone ?? provider.customer_phone ?? provider.msisdn;
  if (rawAmount===undefined || rawAmount===null || rawCurrency===undefined || !rawReference || !rawPhone) {
    throw new Error("ObPay verification omitted required amount, currency, merchant reference or payer phone; deposit remains uncredited.");
  }
  const amount=Number(rawAmount);
  const currency=String(rawCurrency).toUpperCase();
  const providerRef=String(rawReference);
  const providerId=String(provider.transaction_id || provider.transactionId || provider.id || provider.provider_transaction_id || provider.providerTransactionId || provider.oboTransactionId || "");
  const normalizeUgPhone=value=>{let digits=String(value||"").replace(/\D/g,"");if(digits.startsWith("0"))digits="256"+digits.slice(1);return digits;};
  const providerPhone=normalizeUgPhone(rawPhone);
  const expectedPhone=normalizeUgPhone(deposit.payment_phone_e164);
  if (!Number.isSafeInteger(amount) || amount!==Number(deposit.amount_minor) || currency!=="UGX" || providerRef!==deposit.reference || !providerPhone || !expectedPhone || providerPhone!==expectedPhone || !providerId) {
    throw new Error("ObPay transaction does not exactly match the local deposit reference, amount, currency, payer phone and provider transaction ID.");
  }
  const wallet="wallet-"+deposit.investor_id;
  await env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts(id,owner_user_id,account_code,currency,account_name,created_at) VALUES(?,?,'WALLET_AVAILABLE','UGX','Available wallet balance',?)")
    .bind(wallet,deposit.investor_id,new Date().toISOString()).run();
  const clearing=await ensurePlatformAccount(env,"PLATFORM_DEPOSIT_CLEARING","ObPay deposit clearing");
  const txId="deposit-credit-"+deposit.id;
  await postLedger(env,{id:txId,reference:"DEP-POST-"+deposit.reference,key:"obpay_deposit:"+deposit.id,type:"deposit",userId:deposit.investor_id,description:"Confirmed ObPay mobile-money deposit",debitAccount:clearing,creditAccount:wallet,amount});
  const now=new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE deposit_requests SET status='completed',provider_status='successful',provider_transaction_id=?,updated_at=? WHERE id=? AND status<>'completed'")
      .bind(providerId,now,deposit.id),
    env.DB.prepare("UPDATE deposit_requests SET ledger_transaction_id=? WHERE id=? AND ledger_transaction_id IS NULL")
      .bind(txId,deposit.id)
  ]);
  await qualifyReferralCommissions(env,deposit);
}
async function qualifyReferralCommissions(env, deposit) {
  const already=await env.DB.prepare("SELECT 1 AS yes FROM referral_commissions WHERE deposit_request_id=? LIMIT 1").bind(deposit.id).first();
  if (already) return;
  const first=await env.DB.prepare("SELECT id FROM deposit_requests WHERE investor_id=? AND status='completed' ORDER BY created_at,id LIMIT 1").bind(deposit.investor_id).first();
  if (first?.id!==deposit.id) return;
  const rates=[Number(await setting(env,"referral_level_1_bps","2500")),Number(await setting(env,"referral_level_2_bps","200")),Number(await setting(env,"referral_level_3_bps","100"))];
  let current=deposit.investor_id;
  for(let level=1;level<=3;level++){
    const rel=await env.DB.prepare("SELECT referrer_user_id FROM referrals WHERE referred_user_id=? LIMIT 1").bind(current).first();
    if(!rel?.referrer_user_id) break;
    const referrer=rel.referrer_user_id, rate=rates[level-1], amount=Math.floor(Number(deposit.amount_minor)*rate/10000);
    if(amount>0){
      const wallet="wallet-"+referrer;
      await env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts(id,owner_user_id,account_code,currency,account_name,created_at) VALUES(?,?,'WALLET_AVAILABLE','UGX','Available wallet balance',?)")
        .bind(wallet,referrer,new Date().toISOString()).run();
      const expense=await ensurePlatformAccount(env,"PLATFORM_REFERRAL_EXPENSE","Referral commission expense");
      const commissionId="ref-commission-"+deposit.id+"-L"+level;
      const txId="referral-credit-"+deposit.id+"-L"+level;
      await postLedger(env,{id:txId,reference:"REF-"+deposit.reference+"-L"+level,key:"referral:"+deposit.id+":"+level,type:"referral_commission",userId:deposit.investor_id,description:"Level "+level+" referral commission",debitAccount:expense,creditAccount:wallet,amount});
      await env.DB.prepare("INSERT OR IGNORE INTO referral_commissions(id,deposit_request_id,referrer_user_id,referred_user_id,level,rate_bps,amount_minor,ledger_transaction_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(commissionId,deposit.id,referrer,deposit.investor_id,level,rate,amount,txId,new Date().toISOString()).run();
    }
    current=referrer;
  }
  await env.DB.prepare("UPDATE referrals SET status='qualified',qualified_at=COALESCE(qualified_at,?) WHERE referred_user_id=? AND status='registered'")
    .bind(new Date().toISOString(),deposit.investor_id).run();
}
async function verifyObpayDepositTransaction(env, reference, deposit) {
  const response=await obpay(env,"/transactions/"+encodeURIComponent(reference));
  const data=response.transaction||response.payment||response.collection||response;
  const actualReference=String(data.reference||data.provider_reference||data.transaction_reference||data.merchant_reference||data.merchantReference||data.order_reference||"");
  const rawAmount=data.amount_minor??data.amount??data.transaction_amount??data.paid_amount??data.collected_amount;
  const currency=String(data.currency||data.currency_code||"").toUpperCase();
  if(actualReference!==reference||rawAmount===undefined||!Number.isSafeInteger(Number(rawAmount))||Number(rawAmount)!==Number(deposit.amount_minor)||currency!=="UGX") {
    throw new Error("ObPay deposit verification did not exactly match reference, amount and UGX currency; deposit status remains unchanged.");
  }
  return data;
}
async function confirmObpayTransaction(env, reference) {
  const row=await env.DB.prepare("SELECT * FROM deposit_requests WHERE reference=? LIMIT 1").bind(reference).first();
  if(!row)throw new Error("Local deposit reference was not found.");
  const data=await verifyObpayDepositTransaction(env,reference,row);
  if(providerStatus(data.status||data.payment_status||data.state)==="success") await postDepositCredit(env,row,data);
  return data;
}
async function handleObpayWebhook(request, env) {
  if(!env.OBPAY_WEBHOOK_SIGNING_SECRET) return json({error:"Webhook signing secret is not configured."},503);
  const raw=await request.text();
  const signature=(request.headers.get("obpay-signature")||request.headers.get("x-obpay-signature")||request.headers.get("x-webhook-signature")||request.headers.get("x-signature")||"").replace(/^sha256=/i,"").trim().toLowerCase();
  if(!signature) return json({error:"Missing webhook signature."},401);
  const key=await crypto.subtle.importKey("raw",encoder.encode(env.OBPAY_WEBHOOK_SIGNING_SECRET),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const digest=toHex(new Uint8Array(await crypto.subtle.sign("HMAC",key,encoder.encode(raw))));
  if(!constantTimeEqual(digest,signature)) return json({error:"Invalid webhook signature."},401);
  let payload;try{payload=JSON.parse(raw);}catch{return json({error:"Invalid webhook JSON."},400);}
  const envelope=payload.data||payload.payload||payload;
  const event=envelope.transaction||envelope.payout||envelope.payment||envelope;
  const reference=String(event.reference||event.provider_reference||event.transaction_reference||event.merchant_reference||event.merchantReference||event.order_reference||envelope.reference||envelope.merchant_reference||"");
  if(!reference) return json({error:"Webhook reference is missing."},400);
  const eventType=String(payload.event||payload.type||envelope.event||envelope.type||event.event_type||event.type||"");
  const eventStatus=providerStatus(event.status||event.payment_status||event.state||eventType);
  const hash=await sha256(raw);
  const eventId=String(payload.event_id||payload.id||envelope.event_id||event.event_id||event.transaction_id||event.transactionId||reference+":"+eventStatus+":"+hash);
  const now=new Date().toISOString();
  const inserted=await env.DB.prepare("INSERT OR IGNORE INTO provider_webhook_events(id,provider,provider_event_id,provider_reference,event_type,payload_hash,received_at) VALUES(?,'obpay',?,?,?,?,?)")
    .bind(crypto.randomUUID(),eventId,reference,String(payload.event||payload.type||eventStatus),hash,now).run();
  if(!inserted.meta?.changes){const existing=await env.DB.prepare("SELECT processed_at FROM provider_webhook_events WHERE provider='obpay' AND provider_event_id=?").bind(eventId).first();if(existing?.processed_at)return json({ok:true,duplicate:true});}
  try{
    const deposit=await env.DB.prepare("SELECT * FROM deposit_requests WHERE reference=? LIMIT 1").bind(reference).first();
    const withdrawal=await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE reference=? LIMIT 1").bind(reference).first();
    if(!deposit&&!withdrawal){
      // Keep unmatched signed events unprocessed so a delayed local write can be reconciled
      // on provider retry; never silently consume an event with an unknown reference.
      return json({error:"No local transaction matches this ObPay reference yet; retry delivery later."},503);
    }
    if(deposit){
      const verified=await verifyObpayDepositTransaction(env,reference,deposit);
      const verifiedStatus=providerStatus(verified.status||verified.payment_status||verified.state);
      // A signed webhook is only a reconciliation signal. It must never override
      // a pending/unknown authoritative transaction lookup and trigger a wallet credit.
      if(verifiedStatus==="pending") return json({error:"ObPay deposit is not yet confirmed; retry webhook after final settlement."},503);
      if(verifiedStatus==="success") await postDepositCredit(env,deposit,verified);
      else if(verifiedStatus==="failed") await env.DB.prepare("UPDATE deposit_requests SET provider_status='failed',status='rejected',updated_at=? WHERE id=? AND status='pending'").bind(now,deposit.id).run();
    }else if(withdrawal){
      const verified=await verifyObpayPayoutTransaction(env,reference,withdrawal);
      const verifiedStatus=providerStatus(verified.status||verified.payment_status||verified.state);
      // A webhook's claimed status cannot override an authoritative pending lookup.
      // Return 503 so the provider can retry this event after settlement is final.
      if(verifiedStatus==="pending") return json({error:"ObPay payout is not yet confirmed; retry webhook after final settlement."},503);
      if(verifiedStatus==="success"){
        await settleWithdrawal(env,withdrawal);
        await env.DB.prepare("UPDATE withdrawal_requests SET provider_transaction_id=?,provider_reference=?,status='completed',provider_status='successful',updated_at=? WHERE id=? AND status IN ('approved','pending')").bind(verified.__verifiedTransactionId,reference,now,withdrawal.id).run();
      }else if(verifiedStatus==="failed") await releaseWithdrawal(env,withdrawal,"ObPay payout failed");
    }
    await env.DB.prepare("UPDATE provider_webhook_events SET processed_at=? WHERE provider='obpay' AND provider_event_id=?").bind(new Date().toISOString(),eventId).run();
    return json({ok:true});
  }catch(error){
    console.error("ObPay webhook processing failed:",error);
    return json({error:"Webhook could not be reconciled yet."},503);
  }
}
async function releaseWithdrawal(env, withdrawal, reason) {
  if(withdrawal.status==="rejected"||withdrawal.status==="completed") return;
  const clearing=await ensurePlatformAccount(env,"PLATFORM_WITHDRAWAL_CLEARING","ObPay withdrawal clearing");
  const wallet="wallet-"+withdrawal.investor_id;
  const txId="withdrawal-release-"+withdrawal.id;
  await postLedger(env,{id:txId,reference:"WREL-"+withdrawal.reference,key:"withdrawal_release:"+withdrawal.id,type:"withdrawal_release",userId:withdrawal.investor_id,description:reason,debitAccount:clearing,creditAccount:wallet,amount:Number(withdrawal.amount_minor)});
  await env.DB.prepare("UPDATE withdrawal_requests SET status='rejected',provider_status='failed',review_note=COALESCE(review_note,?),updated_at=? WHERE id=? AND status NOT IN ('completed','rejected')").bind(String(reason||"Provider confirmed payout failure").slice(0,220),new Date().toISOString(),withdrawal.id).run();
}




async function recordObpayHealth(env) {
  const now=new Date().toISOString();
  try {
    const response=await obpay(env,"/ping");
    let webhookState="unavailable",webhookEvents="[]";
    try{
      const hooks=await obpay(env,"/webhooks");
      const list=Array.isArray(hooks.webhooks)?hooks.webhooks:Array.isArray(hooks)?hooks:[];
      const expected="https://lifelinesupply.xyz/obpay/webhook";
      const match=list.find(item=>item.url===expected&&item.active!==false);
      webhookState=match?"registered":"missing";
      webhookEvents=JSON.stringify(match?.events||[]);
    }catch(error){console.warn("ObPay webhook list check failed:",String(error).slice(0,140));}
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO platform_settings(setting_key,setting_value,updated_at) VALUES('obpay_connection_status','connected',?)").bind(now),
      env.DB.prepare("INSERT OR REPLACE INTO platform_settings(setting_key,setting_value,updated_at) VALUES('obpay_connection_checked_at',?,?)").bind(now,now),
      env.DB.prepare("INSERT OR REPLACE INTO platform_settings(setting_key,setting_value,updated_at) VALUES('obpay_webhook_status',?,?)").bind(webhookState,now),
      env.DB.prepare("INSERT OR REPLACE INTO platform_settings(setting_key,setting_value,updated_at) VALUES('obpay_webhook_events',?,?)").bind(webhookEvents,now)
    ]);
    return {connected:true,webhookState,message:typeof response.message==="string"?response.message.slice(0,100):null};
  } catch(error) {
    console.error("ObPay scheduled connectivity check failed:",error);
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO platform_settings(setting_key,setting_value,updated_at) VALUES('obpay_connection_status','unavailable',?)").bind(now),
      env.DB.prepare("INSERT OR REPLACE INTO platform_settings(setting_key,setting_value,updated_at) VALUES('obpay_connection_checked_at',?,?)").bind(now,now)
    ]);
    return {connected:false};
  }
}

async function reconcilePendingObpay(env) {
  const deposits=await env.DB.prepare("SELECT * FROM deposit_requests WHERE status='pending' AND payment_method='ObPay Mobile Money' ORDER BY created_at LIMIT 100").all();
  const withdrawals=await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE (status IN ('approved','pending') OR (status='completed' AND provider_transaction_id IS NULL)) AND payout_method='ObPay Mobile Money' ORDER BY created_at LIMIT 100").all();
  const depositResults=[],withdrawalResults=[];
  let completedDeposits=0,completedWithdrawals=0,failed=0;
  const markEvents=async reference=>{
    await env.DB.prepare("UPDATE provider_webhook_events SET processed_at=? WHERE provider='obpay' AND provider_reference=? AND processed_at IS NULL").bind(new Date().toISOString(),reference).run();
  };
  for(const row of deposits.results||[]){
    const item={reference:row.reference,status:"pending",amountUGX:Number(row.amount_minor)};
    try{
      const p=await verifyObpayDepositTransaction(env,row.reference,row);
      const status=providerStatus(p.status||p.payment_status||p.state);
      if(status==="success"){await postDepositCredit(env,row,p);await markEvents(row.reference);completedDeposits++;item.status="completed";}
      else if(status==="failed"){await env.DB.prepare("UPDATE deposit_requests SET status='rejected',provider_status='failed',updated_at=? WHERE id=? AND status='pending'").bind(new Date().toISOString(),row.id).run();await markEvents(row.reference);failed++;item.status="failed";}
      else item.status="still_processing";
    }catch(error){
      const message=String(error).replace(/^Error:\s*/,"").slice(0,240);
      if(/ObPay HTTP 404: No transaction with that reference/i.test(message)){
        // A lookup 404 is not proof that a collection was never initiated or paid.
        // Preserve the customer request as pending and surface it for investigation.
        await env.DB.prepare("UPDATE deposit_requests SET provider_status='not_found',review_note='ObPay lookup returned 404. Deposit remains pending; verify the merchant dashboard before any rejection.',updated_at=? WHERE id=? AND status='pending'").bind(new Date().toISOString(),row.id).run();
        item.status="needs_investigation";
        item.message="ObPay lookup returned 404. Deposit remains pending and has not been credited or rejected; check the merchant dashboard.";
      }else {item.status="needs_investigation";item.message=message;}
    }
    depositResults.push(item);
  }
  const completed=await env.DB.prepare("SELECT * FROM deposit_requests WHERE status='completed' ORDER BY updated_at DESC LIMIT 100").all();
  for(const row of completed.results||[]){try{await qualifyReferralCommissions(env,row);}catch(error){console.warn("Referral commission reconciliation deferred:",row.reference,String(error).slice(0,160));}}
  for(const row of withdrawals.results||[]){
    const item={reference:row.reference,status:"still_processing",amountUGX:Number(row.amount_minor)};
    try{
      const p=await verifyObpayPayoutTransaction(env,row.reference,row);
      const status=providerStatus(p.status||p.payment_status||p.state);
      if(status==="success"){
        await settleWithdrawal(env,row);
        const updated=await env.DB.prepare("UPDATE withdrawal_requests SET provider_transaction_id=?,provider_reference=?,status='completed',provider_status='successful',review_note=NULL,updated_at=? WHERE id=? AND status IN ('approved','pending','completed')").bind(p.__verifiedTransactionId,row.reference,new Date().toISOString(),row.id).run();
        if(updated.meta?.changes){await markEvents(row.reference);completedWithdrawals++;item.status="completed";}
        else item.status="state_changed_review";
      }else if(status==="failed"&&row.status!=="completed"){
        await releaseWithdrawal(env,row,"ObPay confirmed payout failed during reconciliation");
        await markEvents(row.reference);failed++;item.status="failed_funds_released";
      }else if(status==="failed"&&row.status==="completed") item.status="provider_failed_but_locally_completed";
      else item.status="still_processing";
    }catch(error){
      const message=String(error).replace(/^Error:\s*/,"").slice(0,240);
      if(/ObPay HTTP 404: No transaction with that reference/i.test(message)){
        // A 404 is not proof that an in-flight payout was never accepted.
        // Flag for explicit administrator review; never release automatically.
        await env.DB.prepare("UPDATE withdrawal_requests SET provider_status='not_found',review_note=?,updated_at=? WHERE id=? AND status IN ('approved','pending') AND provider_status IN ('submitting','pending','not_found')").bind("ObPay lookup returned 404. Merchant dashboard checked; administrator confirmation is required before releasing reserved funds.",new Date().toISOString(),row.id).run();
        item.status="not_found_needs_admin_confirmation";
        item.message="ObPay returned 404. Funds remain reserved pending administrator confirmation.";
      }else{
        item.status="needs_investigation";
        item.message=message;
      }
    }
    withdrawalResults.push(item);
  }
  const counts=list=>({checked:list.length,completed:list.filter(x=>x.status==="completed").length,processing:list.filter(x=>x.status==="still_processing").length,needsInvestigation:list.filter(x=>["needs_investigation","state_changed_review","provider_failed_but_locally_completed"].includes(x.status)).length,failed:list.filter(x=>["failed","failed_funds_released","not_found"].includes(x.status)).length});
  return {completedDeposits,completedWithdrawals,failed,depositSummary:counts(depositResults),withdrawalSummary:counts(withdrawalResults),deposits:depositResults,withdrawals:withdrawalResults,limits:{deposits:100,withdrawals:100}};
}

async function verifyObpayPayoutTransaction(env, reference, withdrawal) {
  const response=await obpay(env,"/transactions/"+encodeURIComponent(reference));
  const data=response.transaction||response.payout||response.payment||response;
  const actualReference=String(data.reference||data.provider_reference||data.transaction_reference||data.merchant_reference||data.merchantReference||data.order_reference||"");
  const currency=String(data.currency||data.currency_code||"").toUpperCase();
  const transactionId=String(data.transaction_id||data.transactionId||data.provider_transaction_id||data.providerTransactionId||data.oboTransactionId||data.id||"");
  const type=String(data.type||data.transaction_type||"").toLowerCase();
  const status=providerStatus(data.status||data.payment_status||data.state);
  const identityErrors=[];
  if(actualReference!==reference)identityErrors.push("merchant reference mismatch or missing");
  if(type!=="payout")identityErrors.push("transaction type is not confirmed as payout");
  if(currency!=="UGX")identityErrors.push("currency mismatch or missing (provider returned "+(currency||"blank")+")");
  if(!transactionId)identityErrors.push("provider transaction ID missing");
  if(identityErrors.length){
    const keys=Object.keys(data||{}).filter(key=>!/phone|name|email|token|secret|account|address/i.test(key)).slice(0,30);
    throw new Error("ObPay payout identity verification failed: "+identityErrors.join("; ")+". Available response fields: "+keys.join(", ")+". Funds remain reserved.");
  }
  // A provider-confirmed failure means no recipient payout was completed. Verify
  // immutable transaction identity first, then allow the caller to release the
  // reserved gross amount. Do not require a recipient amount for failed records:
  // ObPay may report amount=0 in its API lookup while the merchant dashboard
  // retains the original gross request amount for the failed payout.
  if(status==="failed")return {...data,__verifiedTransactionId:transactionId,__verifiedStatus:"failed"};
  const rawAmount=data.recipient_gets??data.recipient_amount??data.payout_amount??data.net_amount??data.amount_minor??data.amount??data.transaction_amount;
  const expectedAmount=Number(withdrawal.payout_amount_minor??(Number(withdrawal.amount_minor)-Number(withdrawal.tax_amount_minor||0)));
  const amountNumber=rawAmount===undefined||rawAmount===null?NaN:Number(rawAmount);
  if(!Number.isSafeInteger(amountNumber)||amountNumber!==expectedAmount){
    const keys=Object.keys(data||{}).filter(key=>!/phone|name|email|token|secret|account|address/i.test(key)).slice(0,30);
    throw new Error("ObPay payout amount verification needs investigation: expected recipient amount "+expectedAmount+" in stored UGX units; provider amount field was "+(Number.isFinite(amountNumber)?amountNumber:"missing")+". Provider dashboard may display gross amount separately. Available response fields: "+keys.join(", ")+". Funds remain reserved.");
  }
  // Only compare fields explicitly identifying the payout beneficiary.
  const rawPhone=data.recipient_phone||data.payee_phone||data.beneficiary_phone||data.receiver_phone||data.recipient_msisdn;
  if(rawPhone){
    const normalizeUgPhone=value=>{let digits=String(value||"").replace(/\D/g,"");if(digits.startsWith("0"))digits="256"+digits.slice(1);return digits;};
    const digits=normalizeUgPhone(rawPhone);
    const expected=normalizeUgPhone(withdrawal.payout_phone_e164);
    if(!expected||digits!==expected)throw new Error("ObPay payout beneficiary number mismatch; withdrawal remains reserved.");
  }
  return {...data,__verifiedTransactionId:transactionId,__verifiedStatus:status};
}
async function settleWithdrawal(env, withdrawal) {
  const gross=Number(withdrawal.amount_minor);
  const tax=Number(withdrawal.tax_amount_minor||0);
  const net=Number(withdrawal.payout_amount_minor??(gross-tax));
  if(!Number.isSafeInteger(gross)||!Number.isSafeInteger(tax)||!Number.isSafeInteger(net)||gross<=0||tax<0||net<=0||net+tax!==gross)throw new Error("Withdrawal tax and payout amounts do not reconcile.");
  const clearing=await ensurePlatformAccount(env,"PLATFORM_WITHDRAWAL_CLEARING","ObPay withdrawal clearing");
  const payout=await ensurePlatformAccount(env,"PLATFORM_OBPAY_PAYOUT_SETTLEMENT","ObPay payout settlement");
  await postLedger(env,{id:"withdrawal-settle-net-"+withdrawal.id,reference:"WNET-"+withdrawal.reference,key:"withdrawal_settlement_net:"+withdrawal.id,type:"withdrawal_settlement",userId:withdrawal.investor_id,description:"Confirmed ObPay payout",debitAccount:clearing,creditAccount:payout,amount:net});
  if(tax>0){
    const taxAccount=await ensurePlatformAccount(env,"PLATFORM_WITHDRAWAL_TAX_PAYABLE","Withdrawal tax payable");
    await postLedger(env,{id:"withdrawal-tax-"+withdrawal.id,reference:"WTAX-"+withdrawal.reference,key:"withdrawal_tax:"+withdrawal.id,type:"withdrawal_tax",userId:withdrawal.investor_id,description:"Withdrawal tax withheld",debitAccount:clearing,creditAccount:taxAccount,amount:tax});
  }
}

async function postDailyEarnings(env, scheduledAt = new Date()) {
  const eatDate = new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kampala",year:"numeric",month:"2-digit",day:"2-digit"}).format(scheduledAt);
  const now = scheduledAt.toISOString();
  const rows = await env.DB.prepare("SELECT id,investor_id,package_snapshot,started_at,matures_at FROM investments WHERE status='active' AND started_at<=? AND matures_at>? ORDER BY id").bind(now,now).all();
  const expense = await ensurePlatformAccount(env,"PLATFORM_INVESTMENT_EARNINGS_EXPENSE","Investment earnings expense");
  let posted=0;
  for (const item of rows.results || []) {
    let snapshot={}; try { snapshot=JSON.parse(item.package_snapshot||"{}"); } catch {}
    let terms={}; try { terms=typeof snapshot.returnStructure==="string"?JSON.parse(snapshot.returnStructure):snapshot.returnStructure||{}; } catch {}
    const amount=Number(terms.daily_income_ugx);
    if(!Number.isSafeInteger(amount)||amount<=0) continue;
    const wallet="wallet-"+item.investor_id;
    await env.DB.prepare("INSERT OR IGNORE INTO ledger_accounts(id,owner_user_id,account_code,currency,account_name,created_at) VALUES(?,?,'WALLET_AVAILABLE','UGX','Available wallet balance',?)")
      .bind(wallet,item.investor_id,now).run();
    const earningId="earning-"+item.id+"-"+eatDate;
    const txId="earning-credit-"+item.id+"-"+eatDate;
    await postLedger(env,{id:txId,reference:"EARN-"+item.id+"-"+eatDate,key:"investment_earning:"+item.id+":"+eatDate,type:"investment_earning",userId:item.investor_id,description:"Daily investment earnings for "+eatDate,debitAccount:expense,creditAccount:wallet,amount});
    const insert=await env.DB.prepare("INSERT OR IGNORE INTO investment_earnings(id,investment_id,investor_id,earning_date,amount_minor,ledger_transaction_id,created_at) VALUES(?,?,?,?,?,?,?)")
      .bind(earningId,item.id,item.investor_id,eatDate,amount,txId,now).run();
    if(insert.meta?.changes) posted++;
  }
  await env.DB.prepare("UPDATE investments SET status='matured',updated_at=? WHERE status='active' AND matures_at<=?").bind(now,now).run();
  return {earningDate:eatDate,processed:rows.results?.length||0,posted};
}

async function authApi(request, env, url) {
  if (!env.DB) return json({ error: "Service temporarily unavailable." }, 503);
  if (!checkOrigin(request, url)) return json({ error: "Request origin rejected." }, 403);

  if (request.method === "GET" && url.pathname === "/api/obpay/health") {
    try {
      const ping=await obpay(env,"/ping");
      return json({configured:true,authenticated:true,provider:"ObPay",status:"connected",message:typeof ping.message==="string"?ping.message.slice(0,100):null});
    } catch(error) {
      console.error("ObPay health check:",error);
      return json({configured:Boolean(env.OBPAY_SECRET_KEY&&env.OBPAY_WEBHOOK_SIGNING_SECRET),authenticated:false,provider:"ObPay",status:"unavailable",message:"Provider authentication or connectivity check failed."},502);
    }
  }


  if (request.method === "POST" && url.pathname === "/api/admin/bootstrap") {
    const configuredSecret = env.ADMIN_BOOTSTRAP_SECRET;
    const suppliedSecret = request.headers.get("X-Admin-Bootstrap-Secret") || "";
    if (typeof configuredSecret !== "string" || configuredSecret.length < 32 ||
        !constantTimeEqual(suppliedSecret, configuredSecret)) {
      return json({ error: "Bootstrap is unavailable or unauthorized." }, 404);
    }
    const existing = await env.DB.prepare("SELECT COUNT(*) AS count FROM admin_users").first();
    if (Number(existing?.count || 0) !== 0) {
      return json({ error: "Initial administrator has already been created." }, 409);
    }
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!await rateLimit(env, "admin-bootstrap:" + await sha256(ip), 3, 3600)) {
      return json({ error: "Too many bootstrap attempts. Try again later." }, 429);
    }
    let data;
    try { data = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
    const password = data.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !passwordValid(password)) {
      return json({ error: "Provide a valid email and a password with at least 12 characters including uppercase, lowercase and a number." }, 400);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await passwordHash(password, salt);
    try {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO admin_users (id, email, role, is_active, created_at, updated_at) VALUES (?, ?, 'super_admin', 1, ?, ?)")
          .bind(id, email, now, now),
        env.DB.prepare("INSERT INTO admin_credentials (admin_user_id, password_hash, password_salt, password_iterations, password_changed_at) VALUES (?, ?, ?, ?, ?)")
          .bind(id, hash, bytesToBase64(salt), PASSWORD_ITERATIONS, now),
        env.DB.prepare("INSERT INTO audit_logs (id, actor_admin_id, action, entity_type, entity_id, metadata, created_at) VALUES (?, ?, 'admin.initial_bootstrap', 'admin_user', ?, ?, ?)")
          .bind(crypto.randomUUID(), id, id, JSON.stringify({ role: "super_admin" }), now)
      ]);
    } catch (error) {
      console.error("Initial administrator bootstrap failed:", error);
      return json({ error: "Initial administrator could not be created." }, 500);
    }
    return json({ ok: true, message: "Initial super administrator created. Remove ADMIN_BOOTSTRAP_SECRET from Worker secrets now." }, 201);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/auth/login") {
    let data;
    try { data = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
    const password = typeof data.password === "string" ? data.password : "";
    if (!(email.includes("@") && email.indexOf("@") > 0 && email.lastIndexOf(".") > email.indexOf("@") + 1 && email.lastIndexOf(".") < email.length - 1) || password.length < 1 || password.length > 128) {
      return json({ error: "Invalid email or password." }, 400);
    }
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const rateKey = "admin-login:" + await sha256(ip + ":" + email);
    if (!await rateLimit(env, rateKey, 8, 900)) return json({ error: "Too many sign-in attempts. Try again in 15 minutes." }, 429);
    const row = await env.DB.prepare(`
      SELECT a.id, a.is_active, c.password_hash, c.password_salt, c.password_iterations
      FROM admin_users a JOIN admin_credentials c ON c.admin_user_id = a.id
      WHERE lower(a.email) = ? LIMIT 1
    `).bind(email).first();
    let valid = false;
    if (row) {
      const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: base64ToBytes(row.password_salt), iterations: row.password_iterations, hash: "SHA-256" }, key, 256);
      valid = constantTimeEqual(bytesToBase64(new Uint8Array(bits)), row.password_hash);
    } else {
      await passwordHash(password, crypto.getRandomValues(new Uint8Array(16)));
    }
    if (!row || !valid || row.is_active !== 1) return json({ error: "Invalid email or password." }, 401);
    const token = await createAdminSession(env, row.id);
    return json({ ok: true }, 200, { "set-cookie": cookie(token) });
  }

  if (request.method === "GET" && url.pathname === "/api/admin/auth/me") {
    const admin = await currentAdmin(request, env);
    if (!admin) return json({ authenticated: false }, 401);
    return json({ authenticated: true, admin: { id: admin.id, email: admin.email, role: admin.role } });
  }

  if (request.method === "GET" && url.pathname === "/api/admin/obpay/status") {
    const admin=await currentAdmin(request,env);
    if(!admin)return json({error:"Authentication required."},401);
    if(!env.OBPAY_SECRET_KEY||!env.OBPAY_WEBHOOK_SIGNING_SECRET)return json({configured:false,error:"ObPay credentials are not fully configured."},503);
    try{
      const ping=await obpay(env,"/ping");
      let accountStatus="unavailable",merchantId=null,accountPayoutFeeMode=null,accountDetails=null;
      try {
        const account=await obpay(env,"/account");
        accountStatus="available";
        merchantId=account.merchant_id||account.merchantId||account.id||null;
        const feeMode=account.payout_fee_mode??account.payoutFeeMode??account.fee_mode??account.feeMode??account.payout_fee_preference??account.payoutFeePreference??null;
        accountPayoutFeeMode=feeMode===null?null:String(feeMode).toLowerCase();
        accountDetails={merchantId:merchantId?String(merchantId).slice(0,80):null,recordCounts:account.record_counts||account.recordCounts||null};
      } catch(error) { console.warn("ObPay merchant account inspection failed:",String(error).slice(0,120)); }
      let webhookRegistered=false,webhookEvents=[],payoutMethodsStatus="unavailable",payoutMethods=[],balanceStatus="unavailable",balance=null;
      try{
        const hooks=await obpay(env,"/webhooks");
        const list=Array.isArray(hooks.webhooks)?hooks.webhooks:Array.isArray(hooks)?hooks:[];
        const expected="https://lifelinesupply.xyz/obpay/webhook";
        const match=list.find(item=>item.url===expected&&item.active!==false);
        webhookRegistered=Boolean(match);webhookEvents=Array.isArray(match?.events)?match.events:[];
      }catch(error){console.warn("ObPay webhook inspection failed:",String(error).slice(0,120));}
      try{
        const methods=await obpay(env,"/payout-methods?currency=UGX");
        const rawMethods=Array.isArray(methods.methods)?methods.methods:Array.isArray(methods.payout_methods)?methods.payout_methods:Array.isArray(methods)?methods:[];
        payoutMethods=rawMethods.map(item=>({code:String(item.code||item.method||item.network||"").slice(0,40),name:String(item.name||item.label||item.network||"").slice(0,80),enabled:item.enabled!==false&&item.active!==false})).filter(item=>item.code||item.name);
        payoutMethodsStatus="available";
      }catch(error){console.warn("ObPay payout-method inspection failed:",String(error).slice(0,120));}
      try{
        const result=await obpay(env,"/balance?currency=UGX");
        const rawAmount=result.available_balance??result.available??result.balance??null;
        const amount=rawAmount===null?null:Number(rawAmount);
        balance={currency:"UGX",available:Number.isFinite(amount)?amount:null,pending:result.pending_balance??result.pending??null};
        balanceStatus="available";
      }catch(error){console.warn("ObPay UGX balance inspection failed:",String(error).slice(0,120));}
      const missingWebhookEvents=["payout.success","payout.failed"].filter(event=>!webhookEvents.includes(event));
      const payoutMethodsReady=payoutMethodsStatus==="available"&&payoutMethods.some(method=>method.enabled&&/mtn/i.test(method.code+" "+method.name))&&payoutMethods.some(method=>method.enabled&&/airtel/i.test(method.code+" "+method.name));
      const payoutFeeModeVerified=accountPayoutFeeMode===OBPAY_PAYOUT_FEE_MODE||(accountPayoutFeeMode===null&&OBPAY_PAYOUT_FEE_MODE_CONFIRMED);
      const payoutConfigurationReady=OBPAY_PAYOUTS_ENABLED===true&&payoutFeeModeVerified&&webhookRegistered&&missingWebhookEvents.length===0&&payoutMethodsReady;
      const fundingStatus=balanceStatus!=="available"||balance?.available===null?"unverified":Number(balance.available)<=0?"empty":"funds_present";
      const payoutReadiness=!payoutConfigurationReady?"blocked":fundingStatus==="empty"?"funding_required":fundingStatus==="unverified"?"funding_unverified":"configured";
      return json({configured:true,reachable:true,authenticated:true,provider:"ObPay",webhookUrl:"https://lifelinesupply.xyz/obpay/webhook",accountStatus,accountDetails,accountPayoutFeeMode,merchantPaidFeesConfigured:payoutFeeModeVerified,merchantFeePreferenceSource:"ObPay account response when exposed; otherwise merchant dashboard screenshot confirmed 2026-11-27",webhookRegistered,webhookEvents,missingWebhookEvents,payoutMethodsStatus,payoutMethods,payoutMethodsReady,balanceStatus,balance,fundingStatus,payoutsEnabled:OBPAY_PAYOUTS_ENABLED===true,payoutFeeModeConfigured:OBPAY_PAYOUT_FEE_MODE==="account",payoutFeeModeVerified,payoutWebhookEventsReady:missingWebhookEvents.length===0,payoutConfigurationReady,payoutReadiness,message:typeof ping.message==="string"?ping.message.slice(0,120):"ObPay authentication successful."});
    }catch(error){
      console.error("ObPay credential check failed:",error);
      return json({configured:true,reachable:false,authenticated:false,error:"ObPay authentication or connectivity check failed."},502);
    }
  }


  if (request.method === "POST" && url.pathname === "/api/admin/earnings/run") {
    const admin=await currentAdmin(request,env);
    if(!admin)return json({error:"Authentication required."},401);
    if(!["super_admin","investment_manager"].includes(admin.role))return json({error:"Your administrator role cannot post investment earnings."},403);
    const result=await postDailyEarnings(env,new Date());
    await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'investment_earnings.manual_run','platform','daily_earnings',?,?)")
      .bind(crypto.randomUUID(),admin.id,JSON.stringify(result),new Date().toISOString()).run();
    return json({ok:true,...result});
  }

  if (request.method === "POST" && url.pathname === "/api/admin/obpay/collect") {
    const admin=await currentAdmin(request,env);
    if(!admin)return json({error:"Authentication required."},401);
    if(!["super_admin","finance_admin"].includes(admin.role))return json({error:"Your administrator role cannot fund the merchant wallet."},403);
    let data;try{data=await request.json();}catch{return json({error:"Invalid request."},400);}
    const amount=Number(data.amount),phone=normalizeUgandaPhone(data.phone);
    if(!Number.isSafeInteger(amount)||amount<1000||amount>100000000||!phone)return json({error:"Enter a valid Uganda mobile-money number and an amount between UGX 1,000 and UGX 100,000,000."},400);
    const reference="LCSADMDEP"+Date.now().toString(36).toUpperCase()+randomToken(6).replace(/[^A-Z0-9]/gi,"").toUpperCase();
    const now=new Date().toISOString(),id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'obpay.admin_collection_started','payment_provider',?,?,?)")
      .bind(id,admin.id,reference,JSON.stringify({amountUGX:amount,phone,reference,status:"initiating"}),now).run();
    try{
      const result=await obpay(env,"/collect","POST",{amount,phone_number:phone,customer_name:"Lifeline Care Supply Admin",reference,currency:"UGX",callback_url:"https://lifelinesupply.xyz/obpay/webhook",metadata:{purpose:"admin_merchant_wallet_funding",admin_id:admin.id,reference}},true);
      const status=providerStatus(result.status||result.payment_status||result.state);
      await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'obpay.admin_collection_result','payment_provider',?,?,?)")
        .bind(crypto.randomUUID(),admin.id,reference,JSON.stringify({amountUGX:amount,phone,reference,status:status==="success"?"verification_required":status==="failed"?"failed":"pending",providerReference:String(result.reference||reference),promptSent:result.prompt_sent===true,checkoutUrl:typeof result.checkout_url==="string"?result.checkout_url:null}),new Date().toISOString()).run();
      return json({ok:true,reference,status:status==="success"?"verification_required":status==="failed"?"failed":"pending",promptSent:result.prompt_sent===true,checkoutUrl:typeof result.checkout_url==="string"?result.checkout_url:null,message:typeof result.message==="string"?result.message:"Check your phone for the mobile-money prompt."},201);
    }catch(error){
      console.error("Admin ObPay collection failed:",String(error).slice(0,180));
      await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'obpay.admin_collection_error','payment_provider',?,?,?)")
        .bind(crypto.randomUUID(),admin.id,reference,JSON.stringify({amountUGX:amount,phone,reference,status:"uncertain_or_failed",message:"Provider did not confirm initiation; check ObPay before retrying."}),new Date().toISOString()).run();
      return json({error:"ObPay did not confirm the collection. Check the merchant account and audit record before retrying; do not submit a duplicate.",reference},502);
    }
  }

  if (request.method === "POST" && url.pathname === "/api/admin/obpay/reconcile-withdrawals") {
    const admin=await currentAdmin(request,env);
    if(!admin)return json({error:"Authentication required."},401);
    if(!["super_admin","finance_admin"].includes(admin.role))return json({error:"Your administrator role cannot reconcile payouts."},403);
    const rows=await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE payout_method='ObPay Mobile Money' AND (status IN ('approved','pending') OR (status='completed' AND (provider_transaction_id IS NULL OR provider_transaction_id=''))) ORDER BY created_at LIMIT 100").all();
    const results=[];
    for(const row of rows.results||[]){
      try{
        const verified=await verifyObpayPayoutTransaction(env,row.reference,row);
        const state=providerStatus(verified.status||verified.payment_status||verified.state);
        if(state==="success"){
          await settleWithdrawal(env,row);
          await env.DB.prepare("UPDATE withdrawal_requests SET provider_transaction_id=?,provider_reference=?,status='completed',provider_status='successful',review_note=NULL,updated_at=? WHERE id=? AND status IN ('approved','pending','completed')").bind(verified.__verifiedTransactionId,row.reference,new Date().toISOString(),row.id).run();
          results.push({reference:row.reference,status:"completed",providerTransactionId:verified.__verifiedTransactionId});
        }else if(state==="failed"&&row.status!=="completed"){
          await releaseWithdrawal(env,row,"ObPay confirmed payout failed during admin reconciliation");
          results.push({reference:row.reference,status:"failed_funds_released"});
        }else{
          results.push({reference:row.reference,status:"processing_unconfirmed"});
        }
      }catch(error){
        console.warn("Admin payout reconciliation deferred:",row.reference,String(error).slice(0,160));
        results.push({reference:row.reference,status:"needs_manual_obpay_check"});
      }
    }
    await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'obpay.withdrawals_reconciled','payment_provider','obpay',?,?)")
      .bind(crypto.randomUUID(),admin.id,JSON.stringify({checked:results.length,results}),new Date().toISOString()).run();
    return json({ok:true,checked:results.length,results});
  }

  if (request.method === "POST" && url.pathname === "/api/admin/obpay/payout") {
    const admin=await currentAdmin(request,env);
    if(!admin)return json({error:"Authentication required."},401);
    if(!["super_admin","finance_admin"].includes(admin.role))return json({error:"Your administrator role cannot issue merchant payouts."},403);
    if(!OBPAY_PAYOUTS_ENABLED||OBPAY_PAYOUT_FEE_MODE!=="account")return json({error:"Merchant payouts are not enabled in the confirmed account-fee mode."},503);
    let data;try{data=await request.json();}catch{return json({error:"Invalid request."},400);}
    const amount=Number(data.amount),phone=normalizeUgandaPhone(data.phone),confirmation=data.confirm===true;
    if(!confirmation)return json({error:"Explicit payout confirmation is required."},400);
    if(!Number.isSafeInteger(amount)||amount<1000||amount>100000000||!phone)return json({error:"Enter a valid recipient number and payout amount."},400);
    const payoutPhone=phone.startsWith("+256")?"0"+phone.slice(4):phone;
    let verified;
    try{verified=await obpay(env,"/verify-name","POST",{phone_number:payoutPhone,currency:"UGX",country:"UG"});}
    catch(error){console.warn("Admin ObPay beneficiary verification failed:",String(error).slice(0,160));return json({error:"ObPay could not verify this recipient. No payout was submitted."},503);}
    const verifiedName=String(verified.customer_name||verified.account_name||"").trim();
    if(verified.name_found!==true||!verifiedName)return json({error:"ObPay did not return a verified account name. No payout was submitted."},422);
    const reference="LCSADMPAY"+Date.now().toString(36).toUpperCase()+randomToken(6).replace(/[^A-Z0-9]/gi,"").toUpperCase();
    const now=new Date().toISOString();
    await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'obpay.admin_payout_started','payment_provider',?,?,?)")
      .bind(crypto.randomUUID(),admin.id,reference,JSON.stringify({amountUGX:amount,recipientPhone:phone,verifiedName,reference,status:"submitting",feeMode:"account"}),now).run();
    try{
      const result=await obpay(env,"/payouts","POST",{amount,currency:"UGX",phone_number:payoutPhone,customer_name:verifiedName,reference,callback_url:"https://lifelinesupply.xyz/obpay/webhook",description:"Lifeline Care Supply admin merchant payout",metadata:{purpose:"admin_merchant_payout",admin_id:admin.id,reference}},true);
      const providerReference=String(result.reference||"");
      if(result.duplicate!==true&&providerReference!==reference)throw new Error("Provider payout reference mismatch; check ObPay before retrying.");
      const fee=Number(result.fee),recipientGets=Number(result.recipient_gets),totalDebit=Number(result.total_debit);
      const feeConfirmed=String(result.fee_mode||"").toLowerCase()==="account"&&Number.isFinite(fee)&&fee>=0&&recipientGets===amount&&totalDebit===amount+fee;
      const state=providerStatus(result.status||result.payment_status||result.state);
      const record={amountUGX:amount,recipientPhone:phone,verifiedName,reference,providerReference:providerReference||reference,status:result.duplicate===true?"duplicate_pending":state==="success"?"successful":state==="failed"?"failed":"pending",feeUGX:feeConfirmed?fee:null,totalDebitUGX:feeConfirmed?totalDebit:null,recipientGetsUGX:feeConfirmed?recipientGets:null,feeMode:result.fee_mode||null,feeConfirmed,providerTransactionId:String(result.transaction_id||result.id||"")||null};
      await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'obpay.admin_payout_result','payment_provider',?,?,?)")
        .bind(crypto.randomUUID(),admin.id,reference,JSON.stringify(record),new Date().toISOString()).run();
      return json({ok:true,...record,message:result.duplicate===true?"ObPay reports this reference already exists. Check transaction status before any further action.":state==="success"?"ObPay reports the payout as successful.":state==="failed"?"ObPay reports the payout failed.":"Payout submitted; confirm its final status in ObPay before treating it as complete."},201);
    }catch(error){
      console.error("Admin ObPay payout outcome uncertain:",String(error).slice(0,180));
      await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'obpay.admin_payout_uncertain','payment_provider',?,?,?)")
        .bind(crypto.randomUUID(),admin.id,reference,JSON.stringify({amountUGX:amount,recipientPhone:phone,verifiedName,reference,status:"uncertain",message:"Do not retry until the reference is checked in ObPay."}),new Date().toISOString()).run();
      return json({error:"ObPay did not return a definitive payout result. Check this reference in the merchant account before retrying.",reference},502);
    }
  }

  if (request.method === "POST" && url.pathname === "/api/admin/obpay/reconcile") {
    const admin=await currentAdmin(request,env);
    if(!admin)return json({error:"Authentication required."},401);
    if(!["super_admin","finance_admin"].includes(admin.role))return json({error:"Your administrator role cannot reconcile payments."},403);
    const result=await reconcilePendingObpay(env);
    await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'obpay.manual_reconciliation','payment_provider','obpay',?,?)")
      .bind(crypto.randomUUID(),admin.id,JSON.stringify(result),new Date().toISOString()).run();
    return json({ok:true,...result});
  }

  const withdrawalAction = url.pathname.match(/^\/api\/admin\/withdrawals\/([^/]+)\/(approve|reject)$/);
  if (request.method === "POST" && withdrawalAction) {
    const admin = await currentAdmin(request, env);
    if (!admin) return json({ error: "Authentication required." }, 401);
    if (!["super_admin", "finance_admin"].includes(admin.role)) {
      return json({ error: "Your administrator role cannot manage withdrawals." }, 403);
    }
    const withdrawalId = decodeURIComponent(withdrawalAction[1]);
    const action = withdrawalAction[2];
    const withdrawal = await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE id = ? LIMIT 1")
      .bind(withdrawalId).first();
    if (!withdrawal) return json({ error: "Withdrawal request not found." }, 404);
    let actionData={};try{actionData=await request.json();}catch{}
    const confirmedProviderFailure=action==="reject"&&actionData.confirmProviderFailed===true&&withdrawal.provider_status==="submitting"&&withdrawal.status==="approved";
    const confirmedProviderNotFound=action==="reject"&&actionData.confirmProviderNotFound===true&&withdrawal.provider_status==="not_found"&&withdrawal.status==="approved";
    if (withdrawal.status !== "pending" && !confirmedProviderFailure && !confirmedProviderNotFound) return json({ error: "Only pending withdrawals or approved payouts with a specifically confirmed provider outcome can be actioned." }, 409);
    if(confirmedProviderNotFound&&withdrawal.reference!=="LCSWDRMX3LACOOPPFRQQG") return json({error:"This not-found confirmation is restricted to the individually verified reference."},409);
    if (action === "approve") {
      return json({
        error: "ObPay payout submission is paused until its live payout request contract is verified. The withdrawal remains pending and reserved; no payout was sent."
      }, 503);
    }
    await releaseWithdrawal(env, withdrawal, confirmedProviderNotFound
      ? "ObPay merchant dashboard and transaction lookup both confirmed reference not found; administrator explicitly authorized release."
      : confirmedProviderFailure
        ? "ObPay payout failure confirmed by administrator; reserved wallet funds released."
        : "Withdrawal rejected by administrator");
    await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'withdrawal.rejected','withdrawal_request',?,?,?)")
      .bind(crypto.randomUUID(), admin.id, withdrawal.id, JSON.stringify({ reference: withdrawal.reference, confirmedProviderFailure, confirmedProviderNotFound, confirmationSource: confirmedProviderNotFound ? "ObPay API 404 and merchant dashboard no transaction result; admin confirmation" : null }), new Date().toISOString()).run();
    return json({ ok: true, status: "rejected", reference: withdrawal.reference });
  }

  const publishPackage = url.pathname.match(/^\/api\/admin\/packages\/([^/]+)\/publish$/);
  if (request.method === "POST" && publishPackage) {
    const admin = await currentAdmin(request, env);
    if (!admin) return json({ error: "Authentication required." }, 401);
    if (!["super_admin", "investment_manager"].includes(admin.role)) {
      return json({ error: "Your administrator role cannot publish investment packages." }, 403);
    }
    const packageId = decodeURIComponent(publishPackage[1]);
    const pkg = await env.DB.prepare("SELECT id, name, duration_days, return_structure, risk_disclosure, terms_version, status FROM investment_packages WHERE id = ? LIMIT 1")
      .bind(packageId).first();
    if (!pkg) return json({ error: "Investment package not found." }, 404);
    if (!["draft", "paused"].includes(pkg.status)) return json({ error: "Only draft or paused packages can be published." }, 409);
    let terms;
    try { terms = JSON.parse(pkg.return_structure || "{}"); } catch { terms = null; }
    const dailyIncome = Number(terms?.daily_income_ugx);
    const duration = Number(pkg.duration_days);
    if (!Number.isSafeInteger(dailyIncome) || dailyIncome <= 0 ||
        !Number.isSafeInteger(duration) || duration <= 0 ||
        typeof pkg.risk_disclosure !== "string" || !pkg.risk_disclosure.trim() ||
        typeof pkg.terms_version !== "string" || !pkg.terms_version.trim()) {
      return json({ error: "Package terms are incomplete. Add a valid daily income, duration, risk disclosure and terms version before publishing." }, 409);
    }
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE investment_packages SET status = 'published', published_at = ?, updated_at = ? WHERE id = ? AND status IN ('draft','paused')")
      .bind(now, now, packageId).run();
    await env.DB.prepare("INSERT INTO audit_logs(id,actor_admin_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'investment_package.published','investment_package',?,?,?)")
      .bind(crypto.randomUUID(), admin.id, packageId, JSON.stringify({ name: pkg.name, durationDays: duration, termsVersion: pkg.terms_version }), now).run();
    return json({ ok: true, status: "published", packageId });
  }

  if (request.method === "GET" && url.pathname === "/api/admin/data") {
    const admin = await currentAdmin(request, env);
    if (!admin) return json({ error: "Authentication required." }, 401);
    const section = url.searchParams.get("section") || "overview";
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
    const pageLimit = Math.floor(limit);
    const eat = "Africa/Kampala";
    if (section === "overview") {
      const [investors, activeInvestments, pendingDeposits, pendingWithdrawals, successfulDeposits, successfulWithdrawals, todayDeposits, todayWithdrawals, referrals, activeInvestmentTerms] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS count FROM users").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM investments WHERE status = 'active'").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM deposit_requests WHERE status IN ('pending','under_review')").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM withdrawal_requests WHERE status IN ('pending','under_review') OR (status='approved' AND provider_status IN ('submitting','pending','not_found'))").first(),
        env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS total FROM deposit_requests WHERE status = 'completed'").first(),
        env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS total FROM withdrawal_requests WHERE status = 'completed'").first(),
        env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS total FROM deposit_requests WHERE status = 'completed' AND date(created_at,'+3 hours') = date('now','+3 hours')").first(),
        env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS total FROM withdrawal_requests WHERE status = 'completed' AND date(created_at,'+3 hours') = date('now','+3 hours')").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM referrals").first(),
        env.DB.prepare("SELECT package_snapshot FROM investments WHERE status='active'").all()
      ]);
      const nextMidnightEarningsMinor=(activeInvestmentTerms.results||[]).reduce((sum,item)=>{try{const snapshot=JSON.parse(item.package_snapshot||"{}");const terms=typeof snapshot.returnStructure==="string"?JSON.parse(snapshot.returnStructure):snapshot.returnStructure||{};const amount=Number(terms.daily_income_ugx);return sum+(Number.isSafeInteger(amount)&&amount>0?amount:0);}catch{return sum;}},0);
      return json({ section, metrics: {
        totalInvestors: Number(investors?.count || 0),
        activeInvestments: Number(activeInvestments?.count || 0),
        pendingDeposits: Number(pendingDeposits?.count || 0),
        pendingWithdrawals: Number(pendingWithdrawals?.count || 0),
        successfulDepositsMinor: Number(successfulDeposits?.total || 0),
        successfulWithdrawalsMinor: Number(successfulWithdrawals?.total || 0),
        todayDepositsMinor: Number(todayDeposits?.total || 0),
        todayWithdrawalsMinor: Number(todayWithdrawals?.total || 0),
        referrals: Number(referrals?.count || 0),
        nextMidnightEarningsMinor
      }, timezone: eat, paymentActions: "enabled" });
    }
    const queries = {
      investors: "SELECT u.id, u.phone_e164, u.status, u.created_at, p.first_name, p.middle_name, p.last_name FROM users u JOIN investor_profiles p ON p.user_id=u.id ORDER BY u.created_at DESC LIMIT ?",
      packages: "SELECT id, code, name, currency, investment_amount, duration_days, return_structure, risk_disclosure, terms_version, status, published_at, created_at, updated_at FROM investment_packages ORDER BY created_at ASC LIMIT ?",
      investments: "SELECT i.id, i.reference, i.investor_id, u.phone_e164, p.name AS package_name, i.principal_amount, i.currency, i.status, i.started_at, i.matures_at, i.created_at FROM investments i JOIN users u ON u.id=i.investor_id LEFT JOIN investment_packages p ON p.id=i.package_id ORDER BY i.created_at DESC LIMIT ?",
      deposits: "SELECT d.id, d.reference, d.investor_id, u.phone_e164, d.amount_minor, d.currency, d.payment_method, d.provider_reference, d.status, d.created_at, d.updated_at FROM deposit_requests d JOIN users u ON u.id=d.investor_id ORDER BY d.created_at DESC LIMIT ?",
      withdrawals: "SELECT w.id,w.reference,w.investor_id,u.phone_e164,w.amount_minor,w.currency,w.payout_method,w.payout_phone_e164,w.provider_reference,w.provider_status,w.status,w.created_at,w.updated_at FROM withdrawal_requests w JOIN users u ON u.id=w.investor_id ORDER BY w.created_at DESC LIMIT ?",
      referrals: "SELECT r.id, r.referrer_user_id, ru.phone_e164 AS referrer_phone, r.referred_user_id, vu.phone_e164 AS referred_phone, r.status, r.registered_at, r.qualified_at FROM referrals r JOIN users ru ON ru.id=r.referrer_user_id JOIN users vu ON vu.id=r.referred_user_id ORDER BY r.registered_at DESC LIMIT ?",
      audit: "SELECT l.id, l.actor_admin_id, l.actor_user_id, a.email AS admin_email, u.phone_e164 AS investor_phone, l.action, l.entity_type, l.entity_id, l.reason, l.metadata, l.created_at FROM audit_logs l LEFT JOIN admin_users a ON a.id=l.actor_admin_id LEFT JOIN users u ON u.id=l.actor_user_id ORDER BY l.created_at DESC LIMIT ?"
    };

    queries.all_deposits = "SELECT d.id,d.reference,d.investor_id,u.phone_e164,d.amount_minor,d.currency,d.payment_method,d.provider_reference,d.provider_status,d.status,d.created_at,d.updated_at FROM deposit_requests d JOIN users u ON u.id=d.investor_id ORDER BY d.created_at DESC LIMIT ?";
    queries.successful_deposits = "SELECT d.id,d.reference,d.investor_id,u.phone_e164,d.amount_minor,d.currency,d.payment_method,d.provider_reference,d.provider_status,d.status,d.created_at,d.updated_at FROM deposit_requests d JOIN users u ON u.id=d.investor_id WHERE d.status='completed' ORDER BY d.created_at DESC LIMIT ?";
    queries.all_withdrawals = "SELECT w.id,w.reference,w.investor_id,u.phone_e164,w.amount_minor,w.currency,w.payout_method,w.payout_phone_e164,w.provider_reference,w.provider_status,w.status,w.created_at,w.updated_at FROM withdrawal_requests w JOIN users u ON u.id=w.investor_id ORDER BY w.created_at DESC LIMIT ?";
    queries.successful_withdrawals = "SELECT w.id,w.reference,w.investor_id,u.phone_e164,w.amount_minor,w.currency,w.payout_method,w.payout_phone_e164,w.provider_reference,w.provider_status,w.status,w.created_at,w.updated_at FROM withdrawal_requests w JOIN users u ON u.id=w.investor_id WHERE w.status='completed' ORDER BY w.created_at DESC LIMIT ?";
    queries.withdrawals = "SELECT w.id,w.reference,w.investor_id,u.phone_e164,w.amount_minor,w.payout_amount_minor,w.tax_amount_minor,w.currency,w.payout_method,w.payout_phone_e164,w.provider_reference,w.provider_status,w.status,w.created_at,w.updated_at FROM withdrawal_requests w JOIN users u ON u.id=w.investor_id ORDER BY w.created_at DESC LIMIT ?";
    queries.all_withdrawals = "SELECT w.id,w.reference,w.investor_id,u.phone_e164,w.amount_minor,w.payout_amount_minor,w.tax_amount_minor,w.currency,w.payout_method,w.payout_phone_e164,w.provider_reference,w.provider_status,w.status,w.created_at,w.updated_at FROM withdrawal_requests w JOIN users u ON u.id=w.investor_id ORDER BY w.created_at DESC LIMIT ?";
    queries.successful_withdrawals = "SELECT w.id,w.reference,w.investor_id,u.phone_e164,w.amount_minor,w.payout_amount_minor,w.tax_amount_minor,w.currency,w.payout_method,w.payout_phone_e164,w.provider_reference,w.provider_status,w.status,w.created_at,w.updated_at FROM withdrawal_requests w JOIN users u ON u.id=w.investor_id WHERE w.status='completed' ORDER BY w.created_at DESC LIMIT ?";
    queries.active_customers = `SELECT DISTINCT u.id,u.phone_e164,u.status,u.created_at,p.first_name,p.middle_name,p.last_name,
        COALESCE((SELECT SUM(CASE WHEN e.side='credit' THEN e.amount_minor ELSE -e.amount_minor END) FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id=a.id AND e.currency='UGX' WHERE a.owner_user_id=u.id AND a.account_code='WALLET_AVAILABLE' AND a.currency='UGX'),0) AS account_balance_minor,
        COALESCE((SELECT SUM(rc.amount_minor) FROM referral_commissions rc WHERE rc.referrer_user_id=u.id),0) AS referral_commission_earned_minor,
        (SELECT COUNT(*) FROM referrals r WHERE r.referrer_user_id=u.id) AS users_referred,
        COALESCE((SELECT SUM(w.amount_minor) FROM withdrawal_requests w WHERE w.investor_id=u.id AND w.status='completed' AND date(w.created_at,'+3 hours')=date('now','+3 hours')),0) AS today_withdrawal_minor,
        COALESCE((SELECT SUM(w.amount_minor) FROM withdrawal_requests w WHERE w.investor_id=u.id AND w.status='completed'),0) AS total_withdrawn_minor,
        (SELECT COUNT(*) FROM withdrawal_requests w WHERE w.investor_id=u.id AND w.status='completed') AS completed_withdrawal_count,
        (SELECT COUNT(DISTINCT r.referred_user_id) FROM referrals r WHERE r.referrer_user_id=u.id
          AND EXISTS(SELECT 1 FROM deposit_requests d WHERE d.investor_id=r.referred_user_id AND d.status='completed')
          AND EXISTS(SELECT 1 FROM investments ri WHERE ri.investor_id=r.referred_user_id)) AS qualified_referrals,
        COALESCE((SELECT SUM(w.amount_minor) FROM withdrawal_requests w WHERE w.investor_id=u.id AND w.status IN ('pending','approved','completed') AND date(datetime(w.created_at,'+3 hours'))=date('now','+3 hours')),0) AS daily_withdrawal_used_minor,
        CASE
          WHEN u.status!='active' THEN 'not_eligible'
          WHEN NOT EXISTS(SELECT 1 FROM withdrawal_eligibility_exceptions x WHERE x.user_id=u.id AND x.is_active=1)
            AND NOT EXISTS(SELECT 1 FROM deposit_requests d WHERE d.investor_id=u.id AND d.status='completed') THEN 'not_eligible'
          WHEN NOT EXISTS(SELECT 1 FROM withdrawal_eligibility_exceptions x WHERE x.user_id=u.id AND x.is_active=1)
            AND NOT EXISTS(SELECT 1 FROM investments ai WHERE ai.investor_id=u.id AND ai.status='active') THEN 'not_eligible'
          WHEN NOT EXISTS(SELECT 1 FROM withdrawal_eligibility_exceptions x WHERE x.user_id=u.id AND x.is_active=1)
            AND (SELECT COUNT(*) FROM withdrawal_requests cw WHERE cw.investor_id=u.id AND cw.status='completed')=1
            AND (SELECT COUNT(DISTINCT r.referred_user_id) FROM referrals r WHERE r.referrer_user_id=u.id
              AND EXISTS(SELECT 1 FROM deposit_requests d WHERE d.investor_id=r.referred_user_id AND d.status='completed')
              AND EXISTS(SELECT 1 FROM investments ri WHERE ri.investor_id=r.referred_user_id))<2 THEN 'not_eligible'
          WHEN NOT EXISTS(SELECT 1 FROM withdrawal_eligibility_exceptions x WHERE x.user_id=u.id AND x.is_active=1)
            AND (SELECT COUNT(*) FROM withdrawal_requests cw WHERE cw.investor_id=u.id AND cw.status='completed')>=2
            AND (SELECT COUNT(DISTINCT r.referred_user_id) FROM referrals r WHERE r.referrer_user_id=u.id
              AND EXISTS(SELECT 1 FROM deposit_requests d WHERE d.investor_id=r.referred_user_id AND d.status='completed')
              AND EXISTS(SELECT 1 FROM investments ri WHERE ri.investor_id=r.referred_user_id))<1 THEN 'not_eligible'
          WHEN COALESCE((SELECT SUM(w.amount_minor) FROM withdrawal_requests w WHERE w.investor_id=u.id AND w.status IN ('pending','approved','completed') AND date(datetime(w.created_at,'+3 hours'))=date('now','+3 hours')),0)>5000 THEN 'daily_limit'
          WHEN COALESCE((SELECT SUM(CASE WHEN e.side='credit' THEN e.amount_minor ELSE -e.amount_minor END) FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id=a.id AND e.currency='UGX' WHERE a.owner_user_id=u.id AND a.account_code='WALLET_AVAILABLE' AND a.currency='UGX'),0)<5000 THEN 'insufficient_balance'
          ELSE 'eligible'
        END AS withdrawal_eligibility
        FROM users u JOIN investor_profiles p ON p.user_id=u.id JOIN investments i ON i.investor_id=u.id
        WHERE i.status='active' ORDER BY u.created_at DESC LIMIT ?`;

    if (!queries[section]) return json({ error: "Unknown data section." }, 400);
    const result = await env.DB.prepare(queries[section]).bind(pageLimit).all();
    if (section === "referrals") {
      const [links, registered, qualified, credited, level1Bps, level2Bps, level3Bps] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS count FROM referral_codes").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM referrals").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM referrals WHERE status='qualified'").first(),
        env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS total FROM referral_commissions").first(),
        setting(env,"referral_level_1_bps","2500"),
        setting(env,"referral_level_2_bps","200"),
        setting(env,"referral_level_3_bps","100")
      ]);
      return json({
        section, records: result.results || [], timezone: eat, paymentActions: "read_only",
        referralStats: {
          totalLinks: Number(links?.count || 0),
          registered: Number(registered?.count || 0),
          qualified: Number(qualified?.count || 0),
          rewardsCreditedMinor: Number(credited?.total || 0),
          rates: { level1Bps: Number(level1Bps), level2Bps: Number(level2Bps), level3Bps: Number(level3Bps) }
        }
      });
    }
    return json({ section, records: result.results || [], timezone: eat, paymentActions: "read_only" });
  }

  if (request.method === "POST" && url.pathname === "/api/admin/auth/logout") {
    const token = cookieValue(request, "lcs_session");
    if (token) await env.DB.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
  }

  if (request.method === "POST" && url.pathname === "/api/auth/register") {
    let data;
    try { data = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    // Registration intentionally collects no personal name fields.
    // Keep the required profile columns populated with a neutral account label.
    const firstName = "Investor";
    const middleName = null;
    const lastName = "Account";
    const phone = normalizeUgandaPhone(data.phone) || "";
    const password = data.password;
    if (!validPhone(phone) || !userPasswordValid(password)) {
      return json({ error: "Enter a valid Ugandan mobile number as 07XXXXXXXX or +2567XXXXXXXX, and a password with at least 6 characters." }, 400);
    }
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const rateKey = "register:" + await sha256(ip);
    if (!await rateLimit(env, rateKey, 5, 3600)) return json({ error: "Too many registration attempts. Try again later." }, 429);

    const referralCodeInput = typeof data.referralCode === "string" ? data.referralCode.trim().toUpperCase() : "";
    const referrer = referralCodeInput
      ? await env.DB.prepare("SELECT owner_user_id FROM referral_codes WHERE code = ? AND is_active = 1 LIMIT 1").bind(referralCodeInput).first()
      : null;
    if (referralCodeInput && !referrer) return json({ error: "That referral code is invalid or inactive." }, 400);
    const userId = crypto.randomUUID();
    const now = new Date().toISOString();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await passwordHash(password, salt);
    const ownReferralCode = "LCS" + randomToken(9).replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 9);
    try {
      const statements = [
        env.DB.prepare("INSERT INTO users (id, phone_e164, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)").bind(userId, phone, now, now),
        env.DB.prepare("INSERT INTO investor_profiles (user_id, first_name, middle_name, last_name, verification_state, created_at, updated_at) VALUES (?, ?, ?, ?, 'not_started', ?, ?)").bind(userId, firstName, middleName || null, lastName, now, now),
        env.DB.prepare("INSERT INTO user_credentials (user_id, password_hash, password_salt, password_iterations, password_changed_at) VALUES (?, ?, ?, ?, ?)").bind(userId, hash, bytesToBase64(salt), PASSWORD_ITERATIONS, now),
        env.DB.prepare("INSERT INTO ledger_accounts (id, owner_user_id, account_code, currency, account_name, created_at) VALUES (?, ?, 'WALLET_AVAILABLE', 'UGX', 'Available wallet balance', ?)").bind("wallet-" + userId, userId, now),
        env.DB.prepare("INSERT INTO referral_codes (id, owner_user_id, code, is_active, created_at) VALUES (?, ?, ?, 1, ?)").bind(crypto.randomUUID(), userId, ownReferralCode, now),
        env.DB.prepare("INSERT INTO audit_logs (id, actor_user_id, action, entity_type, entity_id, metadata, created_at) VALUES (?, ?, 'investor.registered', 'user', ?, ?, ?)").bind(crypto.randomUUID(), userId, userId, JSON.stringify({ channel: "phone_password", welcomeBonusPending: true, referralCodeIssued: true }), now)
      ];
      if (referrer) {
        statements.push(env.DB.prepare("INSERT INTO referrals (id, referral_code_id, referrer_user_id, referred_user_id, status, registered_at) SELECT ?, id, ?, ?, 'registered', ? FROM referral_codes WHERE code = ? AND is_active = 1")
          .bind(crypto.randomUUID(), referrer.owner_user_id, userId, now, referralCodeInput));
      }
      await env.DB.batch(statements);
      await grantWelcomeBonus(env,userId);
    } catch (error) {
      console.error("Investor registration transaction failed:", error);
      if (String(error).includes("UNIQUE")) return json({ error: "Unable to create account with those details. Check the phone number or sign in." }, 409);
      return json({ error: "Account registration could not be completed." }, 500);
    }
    const sessionToken = await createSession(env, userId);
    return json({
      ok: true,
      investor: { id: userId, firstName, middleName: middleName || null, lastName, phone },
      message: "Account created."
    }, 201, { "set-cookie": cookie(sessionToken) });
  }

  if (request.method === "POST" && url.pathname === "/api/auth/login") {
    let data;
    try { data = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const phone = normalizeUgandaPhone(data.phone) || "";
    const password = typeof data.password === "string" ? data.password : "";
    if (!validPhone(phone) || password.length < 1 || password.length > 128) return json({ error: "Invalid phone number or password." }, 400);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const rateKey = "login:" + await sha256(ip + ":" + phone);
    if (!await rateLimit(env, rateKey, 10, 900)) return json({ error: "Too many sign-in attempts. Try again in 15 minutes." }, 429);
    const row = await env.DB.prepare(`
      SELECT u.id, u.status, c.password_hash, c.password_salt, c.password_iterations
      FROM users u JOIN user_credentials c ON c.user_id = u.id
      WHERE u.phone_e164 = ? LIMIT 1
    `).bind(phone).first();
    let valid = false;
    if (row) {
      const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({
        name: "PBKDF2",
        salt: base64ToBytes(row.password_salt),
        iterations: row.password_iterations,
        hash: "SHA-256"
      }, key, 256);
      valid = constantTimeEqual(bytesToBase64(new Uint8Array(bits)), row.password_hash);
    } else {
      // Comparable password-hash work for unknown phone numbers.
      await passwordHash(password, crypto.getRandomValues(new Uint8Array(16)));
    }
    if (!row || !valid || row.status !== "active") return json({ error: "Invalid phone number or password." }, 401);
    try {
      await grantWelcomeBonus(env, row.id);
    } catch (error) {
      console.error("Welcome bonus posting failed after successful authentication:", error);
      return json({ error: "Sign-in could not be completed because account setup is incomplete. Please try again shortly." }, 503);
    }
    const sessionToken = await createSession(env, row.id);
    return json({ ok: true }, 200, { "set-cookie": cookie(sessionToken) });
  }

  if (request.method === "POST" && url.pathname === "/api/investor/password/change") {
    const investor = await currentInvestor(request, env);
    if (!investor) return json({ error: "Authentication required." }, 401);
    let data;
    try { data = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const currentPassword = typeof data.currentPassword === "string" ? data.currentPassword : "";
    const newPassword = typeof data.newPassword === "string" ? data.newPassword : "";
    if (!currentPassword || currentPassword.length > 128 || !userPasswordValid(newPassword)) {
      return json({ error: "Enter your current password and a new password with at least 6 characters." }, 400);
    }
    if (currentPassword === newPassword) return json({ error: "Your new password must be different from your current password." }, 400);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!await rateLimit(env, "password-change:" + await sha256(investor.id + ":" + ip), 5, 900)) {
      return json({ error: "Too many password-change attempts. Try again in 15 minutes." }, 429);
    }
    const credentials = await env.DB.prepare("SELECT password_hash,password_salt,password_iterations FROM user_credentials WHERE user_id=? LIMIT 1")
      .bind(investor.id).first();
    let valid = false;
    if (credentials) {
      const key = await crypto.subtle.importKey("raw", encoder.encode(currentPassword), "PBKDF2", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({
        name: "PBKDF2",
        salt: base64ToBytes(credentials.password_salt),
        iterations: credentials.password_iterations,
        hash: "SHA-256"
      }, key, 256);
      valid = constantTimeEqual(bytesToBase64(new Uint8Array(bits)), credentials.password_hash);
    }
    if (!valid) return json({ error: "Your current password is incorrect." }, 401);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await passwordHash(newPassword, salt);
    const now = new Date().toISOString();
    const sessionToken = cookieValue(request, "lcs_session");
    const sessionHash = sessionToken ? await sha256(sessionToken) : "";
    try {
      await env.DB.batch([
        env.DB.prepare("UPDATE user_credentials SET password_hash=?,password_salt=?,password_iterations=?,password_changed_at=? WHERE user_id=?")
          .bind(hash, bytesToBase64(salt), PASSWORD_ITERATIONS, now, investor.id),
        env.DB.prepare("DELETE FROM auth_sessions WHERE user_id=? AND token_hash<>?")
          .bind(investor.id, sessionHash),
        env.DB.prepare("INSERT INTO audit_logs(id,actor_user_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'investor.password_changed','user',?,'{}',?)")
          .bind(crypto.randomUUID(), investor.id, investor.id, now)
      ]);
    } catch (error) {
      console.error("Investor password change failed:", error);
      return json({ error: "Your password could not be updated. Please try again." }, 500);
    }
    return json({ ok: true, message: "Password updated successfully. Other signed-in devices have been logged out." });
  }

  if (request.method === "POST" && url.pathname === "/api/auth/password-reset/request") {
    let data;
    try { data = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const phone = normalizeUgandaPhone(data.phone) || "";
    if (!validPhone(phone)) return json({ error: "Enter a Ugandan mobile number as 07XXXXXXXX or +2567XXXXXXXX." }, 400);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const phoneHash = await sha256(phone);
    if (!await rateLimit(env, "password-reset-ip:" + await sha256(ip), 5, 900) ||
        !await rateLimit(env, "password-reset-phone:" + phoneHash, 3, 3600)) {
      return json({ error: "Too many recovery requests. Please wait before trying again." }, 429);
    }
    const user = await env.DB.prepare("SELECT id FROM users WHERE phone_e164=? AND status='active' LIMIT 1").bind(phone).first();
    let providerRequestId = null;
    if (user) {
      try {
        const sent = await yoolaVerify(env, "verify-send", {
          phone: phone.slice(1),
          brand_name: "Lifeline Care Supply",
          channel: "sms",
          purpose: "password_reset"
        });
        if (typeof sent.request_id !== "string" || !sent.request_id ||
            (typeof sent.phone === "string" && sent.phone.replace(/\D/g, "") !== phone.slice(1))) {
          throw new Error("Yoola SMS returned an invalid verification request.");
        }
        providerRequestId = sent.request_id;
      } catch (error) {
        console.error("Yoola password recovery SMS failed:", String(error).slice(0, 180));
        return json({ error: "Password recovery is temporarily unavailable. Please try again later." }, 503);
      }
    }
    const challengeToken = randomToken(32);
    const challengeHash = await sha256(challengeToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
    await env.DB.prepare("INSERT INTO password_reset_challenges(id,challenge_hash,user_id,phone_e164,yoola_request_id,expires_at,created_at) VALUES(?,?,?,?,?,?,?)")
      .bind(crypto.randomUUID(), challengeHash, user?.id || null, phone, providerRequestId, expiresAt, now.toISOString()).run();
    return json({
      ok: true,
      challengeToken,
      message: "If an active account matches that number, a verification code has been sent by SMS. The code expires in 10 minutes."
    }, 200);
  }

  if (request.method === "POST" && url.pathname === "/api/auth/password-reset/complete") {
    let data;
    try { data = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const challengeToken = typeof data.challengeToken === "string" ? data.challengeToken : "";
    const code = typeof data.code === "string" ? data.code.trim() : "";
    const newPassword = typeof data.newPassword === "string" ? data.newPassword : "";
    if (!challengeToken || challengeToken.length > 128 || !/^\d{4,8}$/.test(code) || !userPasswordValid(newPassword)) {
      return json({ error: "Enter the SMS verification code and a password with at least 6 characters." }, 400);
    }
    const challengeHash = await sha256(challengeToken);
    const challenge = await env.DB.prepare("SELECT id,user_id,phone_e164,yoola_request_id,expires_at,used_at,failed_attempts FROM password_reset_challenges WHERE challenge_hash=? LIMIT 1")
      .bind(challengeHash).first();
    if (!challenge || !challenge.user_id || !challenge.yoola_request_id || challenge.used_at ||
        Date.parse(challenge.expires_at) <= Date.now() || Number(challenge.failed_attempts) >= 5) {
      return json({ error: "The verification code is invalid or expired. Request a new code." }, 400);
    }
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!await rateLimit(env, "password-reset-check:" + await sha256(challengeHash + ":" + ip), 5, 600)) {
      return json({ error: "Too many code attempts. Request a new verification code." }, 429);
    }
    let checked;
    try {
      checked = await yoolaVerify(env, "verify-check", {
        request_id: challenge.yoola_request_id,
        code
      });
    } catch (error) {
      console.warn("Yoola password recovery verification rejected:", String(error).slice(0, 160));
      await env.DB.prepare("UPDATE password_reset_challenges SET failed_attempts=failed_attempts+1 WHERE id=? AND failed_attempts<5")
        .bind(challenge.id).run();
      return json({ error: "The verification code is incorrect or has expired. Check the code or request a new one." }, 400);
    }
    const verifiedPhone = typeof checked.phone === "string" ? checked.phone.replace(/\D/g, "") : "";
    if (checked.verified !== true || verifiedPhone !== challenge.phone_e164.slice(1)) {
      await env.DB.prepare("UPDATE password_reset_challenges SET failed_attempts=failed_attempts+1 WHERE id=? AND failed_attempts<5")
        .bind(challenge.id).run();
      return json({ error: "The verification code is incorrect or has expired. Check the code or request a new one." }, 400);
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await passwordHash(newPassword, salt);
    const now = new Date().toISOString();
    try {
      await env.DB.batch([
        env.DB.prepare("UPDATE user_credentials SET password_hash=?,password_salt=?,password_iterations=?,password_changed_at=? WHERE user_id=?")
          .bind(hash, bytesToBase64(salt), PASSWORD_ITERATIONS, now, challenge.user_id),
        env.DB.prepare("UPDATE password_reset_challenges SET used_at=? WHERE id=? AND used_at IS NULL")
          .bind(now, challenge.id),
        env.DB.prepare("DELETE FROM auth_sessions WHERE user_id=?").bind(challenge.user_id),
        env.DB.prepare("INSERT INTO audit_logs(id,actor_user_id,action,entity_type,entity_id,metadata,created_at) VALUES(?,?,'investor.password_reset','user',?,'{}',?)")
          .bind(crypto.randomUUID(), challenge.user_id, challenge.user_id, now)
      ]);
    } catch (error) {
      console.error("Investor password reset could not be saved:", error);
      return json({ error: "Your password could not be reset. Please request a new code and try again." }, 500);
    }
    return json({ ok: true, message: "Password reset successfully. Sign in using your new password." }, 200, { "set-cookie": cookie("", 0) });
  }

  if ((request.method === "GET" || request.method === "PUT") && url.pathname === "/api/investor/profile-photo") {
    const investor = await currentInvestor(request, env);
    if (!investor) return json({ error: "Authentication required." }, 401);
    if (request.method === "GET") {
      const row = await env.DB.prepare("SELECT profile_photo_data FROM investor_profiles WHERE user_id = ? LIMIT 1")
        .bind(investor.id).first();
      return json({ photo: row?.profile_photo_data || null });
    }
    let data;
    try { data = await request.json(); } catch { return json({ error: "Invalid photo upload." }, 400); }
    const photo = typeof data.photo === "string" ? data.photo : "";
    if (!photo || photo.length > 350000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(photo)) {
      return json({ error: "Upload a valid JPEG profile photo under the size limit." }, 400);
    }
    await env.DB.prepare("UPDATE investor_profiles SET profile_photo_data = ?, updated_at = ? WHERE user_id = ?")
      .bind(photo, new Date().toISOString(), investor.id).run();
    return json({ ok: true });
  }


  if (request.method === "POST" && url.pathname === "/api/investor/deposits") {
    const investor=await currentInvestor(request,env); if(!investor)return json({error:"Authentication required."},401);
    let data;try{data=await request.json();}catch{return json({error:"Invalid request."},400);}
    const amount=Number(data.amount), phone=typeof data.phone==="string"?(normalizeUgandaPhone(data.phone)||""):investor.phone_e164;
    const min=Number(await setting(env,"minimum_deposit_ugx","15000"));
    if(!Number.isSafeInteger(amount)||amount<min||amount>10000000||!validPhone(phone))return json({error:"Enter a valid mobile-money number and a whole-UGX deposit between UGX "+min+" and UGX 10,000,000."},400);
    const id=crypto.randomUUID(),reference="LCSDEP"+Date.now().toString(36).toUpperCase()+randomToken(5).replace(/[^A-Z0-9]/gi,"").toUpperCase();
    const now=new Date().toISOString();
    await env.DB.prepare("INSERT INTO deposit_requests(id,reference,investor_id,amount_minor,currency,payment_method,provider_reference,status,payment_phone_e164,created_at,updated_at) VALUES(?,?,?,?,'UGX','ObPay Mobile Money',?,'pending',?,?,?)")
      .bind(id,reference,investor.id,amount,reference,phone,now,now).run();
    try{
      const customerName=[investor.first_name,investor.middle_name,investor.last_name].filter(Boolean).join(" ").trim() || "Lifeline Investor";
      const result=await obpay(env,"/collect","POST",{
        amount,
        phone_number:phone,
        customer_name:customerName,
        reference,
        currency:"UGX",
        callback_url:"https://lifelinesupply.xyz/obpay/webhook",
        metadata:{investor_id:investor.id,deposit_id:id}
      },true);
      const providerReference=String(result.reference||reference);
      const providerState=providerStatus(result.status||result.payment_status||result.state);
      await env.DB.prepare("UPDATE deposit_requests SET provider_reference=?,provider_status=?,updated_at=? WHERE id=?")
        .bind(providerReference,providerState==="success"?"successful":providerState==="failed"?"failed":"pending",new Date().toISOString(),id).run();
      // ObPay may return HTTP 200 with a pending PIN prompt or HTTP 202/409 for an
      // uncertain/duplicate reference. Keep the original reference and never create
      // a second collection for the same customer action.
      return json({ok:true,reference,status:providerState==="success"?"verification_required":"pending",promptSent:result.prompt_sent===true,duplicate:result.duplicate===true,checkoutUrl:typeof result.checkout_url==="string"?result.checkout_url:null,message:typeof result.message==="string"?result.message:"Check the payment prompt on your phone.",provider:result},201);
    }catch(error){
      console.error("ObPay collection initiation outcome is uncertain:",error);
      // Network failures/timeouts can happen after ObPay accepted the collection.
      // Retain the same reference for reconciliation and prevent a duplicate retry.
      await env.DB.prepare("UPDATE deposit_requests SET provider_status='submission_uncertain',review_note='Collection initiation response was not received. Reconcile this reference before creating another collection.',updated_at=? WHERE id=? AND status='pending'").bind(new Date().toISOString(),id).run();
      return json({ok:true,status:"processing",reference,message:"Your deposit request is being checked with the payment provider. Do not submit another payment request for this transaction."},202);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/investor/withdrawals") {
    const investor=await currentInvestor(request,env); if(!investor)return json({error:"Authentication required."},401);
    // Account-mode payouts are enabled from the merchant's confirmed preference.
    // Verify the recipient and reserve funds before submission; reconcile every outcome.
    if(!OBPAY_PAYOUTS_ENABLED||OBPAY_PAYOUT_FEE_MODE!=="account")return json({error:"Automatic ObPay payouts are not enabled for this deployment."},503);
    let data;try{data=await request.json();}catch{return json({error:"Invalid request."},400);}
    const amount=Number(data.amount),phone=typeof data.phone==="string"?(normalizeUgandaPhone(data.phone)||""):investor.phone_e164;
    const recipientName=typeof data.recipientName==="string"?data.recipientName.trim():"";
    const min=Number(await setting(env,"minimum_withdrawal_ugx","5000"));
    if(!Number.isSafeInteger(amount)||amount<min||amount>100000000||!validPhone(phone)||!validName(recipientName))return json({error:"Enter a valid amount, registered mobile-money number and recipient account name."},400);
    // Verify the Uganda MTN/Airtel recipient on the server before reserving any funds.
    // ObPay's name-check endpoint never moves money; never trust a name typed by the investor.
    const payoutPhone=phone.startsWith("+256")?"0"+phone.slice(4):phone;
    let verifiedRecipient;
    try {
      verifiedRecipient=await obpay(env,"/verify-name","POST",{phone_number:payoutPhone,currency:"UGX",country:"UG"});
    } catch(error) {
      console.warn("ObPay recipient name verification failed:",String(error).slice(0,180));
      return json({error:"We could not verify this mobile-money number with ObPay. No withdrawal was created. Check the number and try again shortly."},503);
    }
    const verifiedName=String(verifiedRecipient.customer_name||"").trim();
    if(verifiedRecipient.name_found!==true||!verifiedName) {
      return json({error:"ObPay confirmed the number but did not provide its registered name. Ask the account holder to confirm the registered name before requesting a withdrawal."},422);
    }
    const normalizeRecipientName=value=>String(value||"").normalize("NFKC").trim().replace(/\s+/g," ").toLocaleLowerCase("en");
    if(normalizeRecipientName(recipientName)!==normalizeRecipientName(verifiedName)) {
      return json({error:"The name does not match the name registered to this mobile-money number. Verified name: "+verifiedName},422);
    }
    // A narrowly scoped, admin-authorized exception may waive investment and referral
    // qualification for this account only. Balance, minimum, tax, recipient verification,
    // ledger reservation and provider settlement checks remain mandatory.
    const eligibilityException=await env.DB.prepare("SELECT user_id FROM withdrawal_eligibility_exceptions WHERE user_id=? AND is_active=1 LIMIT 1").bind(investor.id).first();
    if(!eligibilityException){
      const deposit=await env.DB.prepare("SELECT id FROM deposit_requests WHERE investor_id=? AND status='completed' LIMIT 1").bind(investor.id).first();
      const active=await env.DB.prepare("SELECT id FROM investments WHERE investor_id=? AND status='active' LIMIT 1").bind(investor.id).first();
      if(!deposit||!active)return json({error:"Withdrawal eligibility requires a successful deposit and at least one active investment."},403);
      // The first withdrawal is available under the standard eligibility rules.
      // Before the second withdrawal, require at least two qualified referrals.
      // Before the third and every later withdrawal, require at least one.
      const completedWithdrawals=await env.DB.prepare("SELECT COUNT(*) AS total FROM withdrawal_requests WHERE investor_id=? AND status='completed'").bind(investor.id).first();
      const completedWithdrawalCount=Number(completedWithdrawals?.total||0);
      if(completedWithdrawalCount>=1){
        const requiredQualifiedReferrals=completedWithdrawalCount===1?2:1;
        const qualifiedReferralCount=await env.DB.prepare(`
          SELECT COUNT(DISTINCT r.referred_user_id) AS total
          FROM referrals r
          WHERE r.referrer_user_id=?
            AND EXISTS(SELECT 1 FROM deposit_requests d WHERE d.investor_id=r.referred_user_id AND d.status='completed')
            AND EXISTS(SELECT 1 FROM investments i WHERE i.investor_id=r.referred_user_id)
        `).bind(investor.id).first();
        if(Number(qualifiedReferralCount?.total||0)<requiredQualifiedReferrals){
          const requirement=completedWithdrawalCount===1
            ?"To make your second withdrawal, invite at least two users with your referral link. Each must complete a successful deposit and purchase at least one investment package."
            :"To make this withdrawal, ensure at least one user invited with your referral link has completed a successful deposit and purchased at least one investment package.";
          return json({error:requirement},403);
        }
      }
    }
    // Global daily withdrawal cap: UGX 10,000 gross per investor per EAT calendar day.
    // Count pending/approved/completed requests so multiple requests cannot bypass the cap.
    // Rejected requests are excluded because their reserved funds have been returned.
    const dailyLimit=10000;
    const dailyUsage=await env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS total FROM withdrawal_requests WHERE investor_id=? AND status IN ('pending','approved','completed') AND date(datetime(created_at,'+3 hours'))=date('now','+3 hours')")
      .bind(investor.id).first();
    const alreadyRequested=Number(dailyUsage?.total||0);
    if(alreadyRequested+amount>dailyLimit)return json({error:"Your maximum withdrawal is UGX 10,000 per day. You have already requested UGX "+alreadyRequested.toLocaleString("en-UG")+" today (EAT)."},429);
    const balance=await walletBalance(env,investor.id);if(balance<amount)return json({error:"Insufficient available wallet balance."},400);
    // Keep withdrawals paused only after all eligibility, daily-limit, and balance
    // checks have passed. Ineligible users continue receiving their specific requirements.
    // This exits before creating a request, reserving wallet funds, or contacting a payout provider.
    return json({error:"Please try again later, or use stable connection."},503);
    const taxBps=Number(await setting(env,"withdrawal_tax_bps","1500"));
    const tax=Math.floor(amount*taxBps/10000),payoutAmount=amount-tax;
    if(!Number.isSafeInteger(taxBps)||taxBps<0||taxBps>5000||payoutAmount<=0)return json({error:"Withdrawal tax configuration is invalid."},503);
    const id=crypto.randomUUID(),reference="LCSWDR"+Date.now().toString(36).toUpperCase()+randomToken(5).replace(/[^A-Z0-9]/gi,"").toUpperCase(),now=new Date().toISOString();
    const clearing=await ensurePlatformAccount(env,"PLATFORM_WITHDRAWAL_CLEARING","ObPay withdrawal clearing");
    const wallet="wallet-"+investor.id;
    const details=JSON.stringify({recipientName:verifiedName,phone:payoutPhone,currency:"UGX",nameVerified:true,verifiedNetwork:verifiedRecipient.network||null});
    const insertedWithdrawal=await env.DB.prepare("INSERT INTO withdrawal_requests(id,reference,investor_id,amount_minor,currency,payout_method,payout_details_private,payout_phone_e164,payout_amount_minor,tax_amount_minor,status,created_at,updated_at) SELECT ?,?,?,?,'UGX','ObPay Mobile Money',?,?,?,?,'pending',?,? WHERE COALESCE((SELECT SUM(amount_minor) FROM withdrawal_requests WHERE investor_id=? AND status IN ('pending','approved','completed') AND date(datetime(created_at,'+3 hours'))=date('now','+3 hours')),0)+?<=?")
      .bind(id,reference,investor.id,amount,details,phone,payoutAmount,tax,now,now,investor.id,amount,dailyLimit).run();
    if(!insertedWithdrawal.meta?.changes)return json({error:"Your maximum withdrawal is UGX 10,000 per EAT day. Another request may have been submitted at the same time; refresh your balance and try again tomorrow."},429);
    try{
      await postLedger(env,{id:"withdrawal-reserve-"+id,reference:"WRES-"+reference,key:"withdrawal_reserve:"+id,type:"withdrawal_reserve",userId:investor.id,description:"Reserve wallet funds for automatic ObPay withdrawal",debitAccount:wallet,creditAccount:clearing,amount,requireAvailable:true});
    }catch(error){const reserve=await env.DB.prepare("SELECT id FROM ledger_transactions WHERE id=?").bind("withdrawal-reserve-"+id).first();if(!reserve)await env.DB.prepare("DELETE FROM withdrawal_requests WHERE id=?").bind(id).run();throw error;}
    // Persist in-flight state before network I/O. Never retry an ambiguous payout automatically.
    await env.DB.prepare("UPDATE withdrawal_requests SET status='approved',provider_status='submitting',updated_at=? WHERE id=? AND status='pending'").bind(new Date().toISOString(),id).run();
    try{
      const provider=await obpay(env,"/payouts","POST",{
        amount:payoutAmount,
        currency:"UGX",
        phone_number:payoutPhone,
        customer_name:verifiedName,
        reference,
        callback_url:"https://lifelinesupply.xyz/obpay/webhook",
        description:"Lifeline Care Supply investor withdrawal",
        metadata:{investor_id:investor.id,withdrawal_id:id}
      },true);
      const providerReference=String(provider.reference||"");
      if(provider.duplicate!==true&&providerReference!==reference)throw new Error("ObPay payout response reference mismatch; reserved funds remain pending reconciliation.");
      if(provider.duplicate===true){
        const existingRow=await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE id=?").bind(id).first();
        const existing=await verifyObpayPayoutTransaction(env,reference,existingRow);
        const existingState=providerStatus(existing.status||existing.payment_status||existing.state);
        if(existingState==="success"){
          await settleWithdrawal(env,existingRow);
          await env.DB.prepare("UPDATE withdrawal_requests SET provider_transaction_id=?,provider_status='successful',status='completed',updated_at=? WHERE id=? AND status='approved'").bind(existing.__verifiedTransactionId,new Date().toISOString(),id).run();
          return json({ok:true,reference,status:"completed",grossAmount:amount,taxAmount:tax,payoutAmount,message:"The existing ObPay payout was confirmed successfully."},201);
        }
        if(existingState==="failed"){
          const row=await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE id=?").bind(id).first();
          await releaseWithdrawal(env,row,"Existing ObPay payout was confirmed failed");
          return json({error:"ObPay confirmed the existing payout failed. Reserved funds were released.",reference},502);
        }
        await env.DB.prepare("UPDATE withdrawal_requests SET provider_status='pending',updated_at=? WHERE id=? AND status='approved'").bind(new Date().toISOString(),id).run();
        return json({ok:true,reference,status:"processing",message:"ObPay found an existing payout reference. Its status is being checked; do not submit another request."},202);
      }
      const providerState=providerStatus(provider.status||provider.payment_status||provider.state);
      const providerFee=Number(provider.fee);
      const recipientGets=Number(provider.recipient_gets);
      const totalDebit=Number(provider.total_debit);
      const feeMode=String(provider.fee_mode||"");
      // Persist the merchant reference immediately after ObPay accepts the request.
      // Missing fee metadata must never leave an accepted payout invisible as "submitting".
      const responseHasFeeData=provider.fee!==undefined&&provider.recipient_gets!==undefined&&provider.total_debit!==undefined;
      const feeDataValid=responseHasFeeData&&feeMode.toLowerCase()==="account"&&Number.isFinite(providerFee)&&providerFee>=0&&Number.isFinite(recipientGets)&&recipientGets===payoutAmount&&Number.isFinite(totalDebit)&&totalDebit===payoutAmount+providerFee;
      await env.DB.prepare("UPDATE withdrawal_requests SET provider_reference=?,payout_details_private=?,provider_transaction_id=?,provider_status=?,updated_at=? WHERE id=? AND status='approved'")
        .bind(providerReference,JSON.stringify({recipientName,phone:payoutPhone,currency:"UGX",providerFee:Number.isFinite(providerFee)?providerFee:null,totalDebit:Number.isFinite(totalDebit)?totalDebit:null,recipientGets:Number.isFinite(recipientGets)?recipientGets:null,feeMode,feeDataValid}),String(provider.transaction_id||provider.id||providerReference),providerState==="failed"?"failed":"pending",new Date().toISOString(),id).run();
      if(providerState==="failed"){
        const providerMessage=String(provider.message||provider.error||"").replace(/[\\r\\n\\t]+/g," ").slice(0,180);
        const airtelPaused=/airtel\\s+money\\s+uganda/i.test(providerMessage)&&/paused/i.test(providerMessage)&&/nothing was sent/i.test(providerMessage)&&/nothing was taken/i.test(providerMessage);
        await env.DB.prepare("UPDATE withdrawal_requests SET review_note=?,updated_at=? WHERE id=? AND status='approved'")
          .bind("SNAP PAY provider confirmed payout failure"+(providerMessage?": "+providerMessage:"."),new Date().toISOString(),id).run();
        const row=await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE id=?").bind(id).first();
        await releaseWithdrawal(env,row,"SNAP PAY confirmed the automatic payout failed");
        return json({error:airtelPaused?"SNAP PAY is temporarily unable to process Airtel Money Uganda withdrawals. Please try again later. Your wallet balance has been restored; no payment was sent.":"SNAP PAY could not complete this withdrawal. Your reserved wallet balance has been restored. Please check your details or try again later.",reference},502);
      }
      // An accepted payout stays in processing until the transaction lookup confirms success.
      // Incomplete fee metadata is flagged for reconciliation, not treated as a failed payout.
      if(!feeDataValid){
        await env.DB.prepare("UPDATE withdrawal_requests SET review_note='ObPay accepted payout; fee/debit response metadata requires reconciliation.',updated_at=? WHERE id=?").bind(new Date().toISOString(),id).run();
        return json({ok:true,reference,status:"processing",message:"ObPay accepted the payout. It remains processing while the provider transaction is verified."},202);
      }
      if(providerState==="success"){
        const row=await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE id=?").bind(id).first();
        const verified=await verifyObpayPayoutTransaction(env,providerReference,row);
        if(providerStatus(verified.status||verified.payment_status||verified.state)==="success"){
          await settleWithdrawal(env,row);
          await env.DB.prepare("UPDATE withdrawal_requests SET provider_transaction_id=?,provider_reference=?,status='completed',provider_status='successful',updated_at=? WHERE id=?").bind(verified.__verifiedTransactionId,providerReference,new Date().toISOString(),id).run();
        }else{
          return json({ok:true,reference,status:"processing",message:"ObPay has not yet confirmed final payout settlement."},202);
        }
      }
      return json({ok:true,reference,status:providerState==="success"?"completed":"processing",grossAmount:amount,taxAmount:tax,payoutAmount,message:providerState==="success"?"Payout completed.":"Payout submitted to ObPay and is being processed."},201);
    }catch(error){
      const providerHttpStatus=Number(error?.providerHttpStatus||0);
      const rawMessage=String(error?.message||"Provider response was not received.").replace(/[\\r\\n\\t]+/g," ").replace(/(?:\\+?256|0)7\\d{8}/g,"[redacted phone]").slice(0,200);
      const airtelPaused=/airtel\\s+money\\s+uganda/i.test(rawMessage)&&/paused/i.test(rawMessage)&&/nothing was sent/i.test(rawMessage)&&/nothing was taken/i.test(rawMessage);
      const diagnostic=providerHttpStatus
        ? "SNAP PAY provider rejected/blocked payout request (HTTP "+providerHttpStatus+")"+(error?.providerCode?" code "+String(error.providerCode).slice(0,40):"")+": "+rawMessage
        : "Payout submission outcome uncertain: "+rawMessage;
      if(airtelPaused){
        const row=await env.DB.prepare("SELECT * FROM withdrawal_requests WHERE id=?").bind(id).first();
        await releaseWithdrawal(env,row,"SNAP PAY confirmed Airtel Money Uganda payout service temporarily paused; provider confirmed no funds were sent or taken");
        console.warn("SNAP PAY Airtel Money Uganda payout temporarily paused:",reference);
        return json({error:"SNAP PAY is temporarily unable to process Airtel Money Uganda withdrawals. Please try again later. Your wallet balance has been restored; no payment was sent.",reference},503);
      }
      await env.DB.prepare("UPDATE withdrawal_requests SET review_note=?,updated_at=? WHERE id=? AND status='approved'")
        .bind(diagnostic,new Date().toISOString(),id).run();
      console.error("Automatic SNAP PAY payout submission/reconciliation deferred:",reference,diagnostic);
      return json({ok:true,reference,status:"processing",grossAmount:amount,taxAmount:tax,payoutAmount,message:"Your SNAP PAY withdrawal is being checked. Do not submit it again."},202);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/investor/investments") {
    const investor=await currentInvestor(request,env);if(!investor)return json({error:"Authentication required."},401);
    let data;try{data=await request.json();}catch{return json({error:"Invalid request."},400);}
    const pkg=await env.DB.prepare("SELECT * FROM investment_packages WHERE id=? AND status='published' LIMIT 1").bind(String(data.packageId||"")).first();
    if(!pkg)return json({error:"This investment package is not currently available."},404);
    if(data.acceptTerms!==true||String(data.termsVersion||"")!==String(pkg.terms_version||""))return json({error:"Review and accept the current package terms before investing."},400);
    const amount=Number(pkg.investment_amount);if(!Number.isSafeInteger(amount)||amount<=0)return json({error:"Package configuration is invalid."},409);
    // One unified wallet: once the investor has at least one successful deposit,
    // all available wallet credits (deposits, referral commissions, welcome bonus,
    // daily check-ins and earnings) may contribute to an investment purchase.
    const successfulDeposit=await env.DB.prepare("SELECT id FROM deposit_requests WHERE investor_id=? AND status='completed' LIMIT 1").bind(investor.id).first();
    if(!successfulDeposit)return json({error:"You must make at least one successful deposit before purchasing an investment package."},403);
    const balance=await walletBalance(env,investor.id);
    if(balance<amount)return json({error:"Insufficient available wallet balance. Deposit funds or use your eligible wallet rewards to top up."},400);
    const id=crypto.randomUUID(),reference="LCSINV"+Date.now().toString(36).toUpperCase()+randomToken(5).replace(/[^A-Z0-9]/gi,"").toUpperCase();
    const now=new Date().toISOString(),started=now,matures=new Date(Date.now()+Number(pkg.duration_days||90)*86400000).toISOString();
    const platform=await ensurePlatformAccount(env,"PLATFORM_INVESTMENT_PRINCIPAL","Investment principal holding");
    const wallet="wallet-"+investor.id;
    const snapshot=JSON.stringify({id:pkg.id,code:pkg.code,name:pkg.name,amountUGX:amount,durationDays:pkg.duration_days,returnStructure:pkg.return_structure,termsVersion:pkg.terms_version,riskDisclosure:pkg.risk_disclosure});
    await env.DB.prepare("INSERT INTO investments(id,reference,investor_id,package_id,package_snapshot,principal_amount,currency,status,terms_version,terms_accepted_at,started_at,matures_at,created_at,updated_at) VALUES(?,?,?,?,?,?,'UGX','active',?,?,?,?,?,?)")
      .bind(id,reference,investor.id,pkg.id,snapshot,String(amount),pkg.terms_version,now,started,matures,now,now).run();
    try{await postLedger(env,{id:"investment-purchase-"+id,reference:"IP-"+reference,key:"investment_purchase:"+id,type:"investment_purchase",userId:investor.id,description:"Purchase "+pkg.name,debitAccount:wallet,creditAccount:platform,amount,requireAvailable:true});}
    catch(error){const posted=await env.DB.prepare("SELECT id FROM ledger_transactions WHERE id=?").bind("investment-purchase-"+id).first();if(!posted)await env.DB.prepare("DELETE FROM investments WHERE id=?").bind(id).run();throw error;}
    return json({ok:true,reference,status:"active",maturesAt:matures},201);
  }

  if ((request.method === "GET" || request.method === "POST") && url.pathname === "/api/investor/daily-checkin") {
    const investor=await currentInvestor(request,env);
    if(!investor)return json({error:"Authentication required."},401);
    const now=new Date();
    const date=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kampala",year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
    const existing=await env.DB.prepare("SELECT amount_minor FROM daily_checkins WHERE user_id=? AND checkin_date=? LIMIT 1").bind(investor.id,date).first();
    if(request.method==="GET"){
      const configured=Number(await setting(env,"daily_checkin_bonus_ugx","200"));
      if(!Number.isSafeInteger(configured)||configured<=0)return json({error:"Daily check-in reward is not configured."},503);
      return json({available:!existing,claimed:!!existing,amountUGX:existing?Number(existing.amount_minor):configured,date});
    }
    if(existing)return json({ok:true,claimed:false,alreadyClaimed:true,amountUGX:Number(existing.amount_minor),date});
    try{
      const result=await grantDailyCheckIn(env,investor.id);
      return json({ok:true,claimed:!result.alreadyClaimed,alreadyClaimed:!!result.alreadyClaimed,amountUGX:result.amount,date:result.date});
    }catch(error){
      console.error("Daily check-in claim failed:",error);
      return json({error:"Your daily check-in could not be credited. Please try again."},500);
    }
  }

  if (request.method === "GET" && url.pathname === "/api/investor/dashboard") {
    const investor = await currentInvestor(request, env);
    if (!investor) return json({ error: "Authentication required." }, 401);

    const investorId = investor.id;
    // Issue a referral code for legacy accounts that were created before code issuance was enabled.
    const existingReferralCode = await env.DB.prepare("SELECT id,code,is_active,created_at FROM referral_codes WHERE owner_user_id=? LIMIT 1").bind(investorId).first();
    if (!existingReferralCode) {
      const referralNow = new Date().toISOString();
      const newReferralCode = "LCS" + randomToken(9).replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 9);
      await env.DB.prepare("INSERT OR IGNORE INTO referral_codes(id,owner_user_id,code,is_active,created_at) VALUES(?,?,?,1,?)")
        .bind(crypto.randomUUID(),investorId,newReferralCode,referralNow).run();
    }
    const [investmentsResult, depositsResult, withdrawalsResult, referralsResult, referralCode, packagesResult, walletBalance, earningsSummary, referralEarnings, earningsHistory, commissionHistory] = await Promise.all([
      env.DB.prepare(`
        SELECT i.id, i.reference, i.principal_amount, i.currency, i.status, i.package_snapshot,
               i.terms_version, i.terms_accepted_at, i.started_at, i.matures_at,
               i.created_at, p.name AS package_name
        FROM investments i
        LEFT JOIN investment_packages p ON p.id = i.package_id
        WHERE i.investor_id = ?
        ORDER BY i.created_at DESC LIMIT 50
      `).bind(investorId).all(),
      env.DB.prepare(`
        SELECT id, reference, amount_minor, currency, payment_method, status, created_at, updated_at
        FROM deposit_requests WHERE investor_id = ?
        ORDER BY created_at DESC LIMIT 50
      `).bind(investorId).all(),
      env.DB.prepare(`
        SELECT id, reference, amount_minor, currency, payout_method, status, created_at, updated_at
        FROM withdrawal_requests WHERE investor_id = ?
        ORDER BY created_at DESC LIMIT 50
      `).bind(investorId).all(),
      env.DB.prepare(`
        SELECT r.id, r.status, r.registered_at, r.qualified_at, u.phone_e164
        FROM referrals r
        JOIN users u ON u.id = r.referred_user_id
        WHERE r.referrer_user_id = ?
        ORDER BY r.registered_at DESC LIMIT 50
      `).bind(investorId).all(),
      env.DB.prepare("SELECT code, is_active, created_at FROM referral_codes WHERE owner_user_id = ? LIMIT 1")
        .bind(investorId).first(),
      env.DB.prepare(`
        SELECT id, code, name, description, currency, investment_amount,
               duration_days, return_structure, risk_disclosure, terms_version, status
        FROM investment_packages WHERE status IN ('published','draft')
        ORDER BY created_at ASC LIMIT 50
      `).all(),
      env.DB.prepare(`
        SELECT COALESCE(SUM(CASE WHEN e.side = 'credit' THEN e.amount_minor ELSE -e.amount_minor END), 0) AS balance_minor
        FROM ledger_accounts a
        LEFT JOIN ledger_entries e ON e.account_id = a.id AND e.currency = a.currency
        WHERE a.owner_user_id = ? AND a.account_code = 'WALLET_AVAILABLE' AND a.currency = 'UGX'
      `).bind(investorId).first(),
      env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS total,COALESCE(SUM(CASE WHEN earning_date=? THEN amount_minor ELSE 0 END),0) AS today FROM investment_earnings WHERE investor_id=?")
        .bind(new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kampala",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date()),investorId).first(),
      env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS total FROM referral_commissions WHERE referrer_user_id=?")
        .bind(investorId).first(),
      env.DB.prepare("SELECT id,investment_id,earning_date,amount_minor,created_at FROM investment_earnings WHERE investor_id=? ORDER BY earning_date DESC LIMIT 50")
        .bind(investorId).all(),
      env.DB.prepare("SELECT id,deposit_request_id,referred_user_id,level,rate_bps,amount_minor,created_at FROM referral_commissions WHERE referrer_user_id=? ORDER BY created_at DESC LIMIT 50")
        .bind(investorId).all()
    ]);

    const investments = investmentsResult.results || [];
    const deposits = depositsResult.results || [];
    const withdrawals = withdrawalsResult.results || [];
    const referrals = referralsResult.results || [];
    const activeInvestments = investments.filter(item => item.status === "active").length;
    const nextEarningsMinor = investments.filter(item => item.status === "active").reduce((sum,item)=>{try{const snapshot=JSON.parse(item.package_snapshot||"{}");const terms=typeof snapshot.returnStructure==="string"?JSON.parse(snapshot.returnStructure):snapshot.returnStructure||{};const amount=Number(terms.daily_income_ugx);return sum+(Number.isSafeInteger(amount)&&amount>0?amount:0);}catch{return sum;}},0);
    const depositCount = deposits.length;
    const withdrawalCount = withdrawals.length;
    const qualifiedReferrals = referrals.filter(item => item.status === "qualified").length;
    const transactions = [
      ...deposits.map(item => ({ id: item.id, reference: item.reference, type: "Deposit", amountMinor: item.amount_minor, currency: item.currency, status: item.status, createdAt: item.created_at })),
      ...withdrawals.map(item => ({ id: item.id, reference: item.reference, type: "Withdrawal", amountMinor: item.amount_minor, currency: item.currency, status: item.status, createdAt: item.created_at }))
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);

    return json({
      authenticated: true,
      profile: {
        id: investor.id,
        phone: investor.phone_e164,
        status: investor.status,
        createdAt: investor.created_at,
        phoneVerified: Boolean(investor.phone_verified_at),
        displayName: [investor.first_name, investor.middle_name, investor.last_name]
          .filter(Boolean).join(" ").replace(/^Investor Account$/, "Investor") || "Investor"
      },
      metrics: {
        activeInvestments,
        totalInvestments: investments.length,
        depositRequests: depositCount,
        withdrawalRequests: withdrawalCount,
        referrals: referrals.length,
        qualifiedReferrals,
        walletBalanceMinor: Number(walletBalance?.balance_minor || 0),
        walletCurrency: "UGX",
        investmentEarningsMinor: Number(earningsSummary?.total||0),
        todayEarningsMinor: Number(earningsSummary?.today||0),
        referralEarningsMinor: Number(referralEarnings?.total||0),
        totalEarningsMinor: Number(earningsSummary?.total||0)+Number(referralEarnings?.total||0),
        nextEarningsMinor
      },
      investments,
      deposits,
      withdrawals,
      transactions,
      referrals,
      earnings: earningsHistory.results || [],
      referralCommissions: commissionHistory.results || [],
      referralCode: referralCode || null,
      packages: packagesResult.results || []
    });
  }

  if (request.method === "POST" && url.pathname === "/api/auth/logout") {
    const token = cookieValue(request, "lcs_session");
    if (token) await env.DB.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
  }

  if (request.method === "GET" && url.pathname === "/api/auth/me") {
    const investor = await currentInvestor(request, env);
    if (!investor) return json({ authenticated: false }, 401);
    return json({
      authenticated: true,
      investor: {
        id: investor.id,
        phone: investor.phone_e164,
        firstName: investor.first_name,
        middleName: investor.middle_name,
        lastName: investor.last_name,
        phoneVerified: Boolean(investor.phone_verified_at)
      }
    });
  }
  return json({ error: "Not found." }, 404);
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async()=>{
      if(controller.cron==="*/5 * * * *") {
        await reconcilePendingObpay(env);
        return;
      }
      if(controller.cron==="0 21 * * *") {
        await recordObpayHealth(env);
        await reconcilePendingObpay(env);
        await postDailyEarnings(env,new Date(controller.scheduledTime||Date.now()));
      }
    })());
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/admin/setup" || url.pathname === "/admin/setup/") {
      const adminCount = await env.DB.prepare("SELECT COUNT(*) AS count FROM admin_users").first();
      if (Number(adminCount?.count || 0) > 0) return new Response("Not found.", { status: 404, headers: { "cache-control": "no-store" } });
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Initial administrator setup</title><style>
      *{box-sizing:border-box}body{margin:0;min-height:100vh;background:#f3f6f8;color:#17212b;font:16px system-ui,-apple-system,sans-serif;display:grid;place-items:center;padding:20px}.card{width:100%;max-width:440px;background:#fff;border:1px solid #e1e7ec;border-radius:18px;padding:26px;box-shadow:0 12px 36px #14212b12}h1{font-size:23px;margin:0 0 8px}p{color:#5d6b78;line-height:1.5;margin:0 0 22px}.field{display:block;margin:16px 0 6px;font-weight:600;font-size:14px}input{width:100%;padding:13px;border:1px solid #cbd5df;border-radius:10px;font:inherit;background:white;color:#17212b}button{width:100%;padding:14px;border:0;border-radius:10px;background:#123b32;color:white;font-weight:700;font-size:16px;margin-top:22px}button:disabled{opacity:.6}.note{font-size:12px;margin-top:16px;color:#667582}#result{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:18px;padding:12px;border-radius:9px;background:#f2f5f7;display:none}#result.ok{background:#e8f5ed;color:#155b32}#result.err{background:#fff0ef;color:#922b24}</style></head><body><main class="card"><h1>Initial administrator setup</h1><p>Create the first Lifeline Care Supply super administrator. This one-time setup is available only while no administrator exists.</p><form id="setup"><label class="field" for="email">Administrator email</label><input id="email" type="email" autocomplete="username" required><label class="field" for="password">Administrator password</label><input id="password" type="password" autocomplete="new-password" minlength="12" required><label class="field" for="secret">Cloudflare bootstrap secret</label><input id="secret" type="password" autocomplete="off" minlength="32" required><button id="submit" type="submit">Create Administrator</button></form><div id="result" role="status"></div><div class="note">Use a unique password. Your secret and password are sent directly to this website over HTTPS and are not saved by this page.</div></main><script>
      const form=document.getElementById('setup'),button=document.getElementById('submit'),result=document.getElementById('result');
      form.addEventListener('submit',async e=>{e.preventDefault();button.disabled=true;button.textContent='Creating account…';result.style.display='none';
      try{const response=await fetch('/api/admin/bootstrap',{method:'POST',headers:{'Content-Type':'application/json','X-Admin-Bootstrap-Secret':document.getElementById('secret').value},body:JSON.stringify({email:document.getElementById('email').value,password:document.getElementById('password').value})});
      const data=await response.json().catch(()=>({error:'The server returned an unreadable response.'}));result.textContent=data.message||data.error||('HTTP '+response.status);result.className=response.ok?'ok':'err';result.style.display='block';
      if(response.ok){form.reset();button.textContent='Administrator created';}else{button.disabled=false;button.textContent='Create Administrator';}
      }catch(error){result.textContent='Could not reach the server. Check your internet connection and try again.';result.className='err';result.style.display='block';button.disabled=false;button.textContent='Create Administrator';}});
      </script></body></html>`;
      return new Response(html,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"}});
    }
    const adminDashboardPaths = ["/admin", "/admin/", "/admin/index.html"];
    const isAdminDashboard = adminDashboardPaths.includes(url.pathname);
    const isAdminLogin = url.pathname === "/admin/login" || url.pathname === "/admin/login/";
    if (isAdminDashboard || isAdminLogin) {
      const admin = await currentAdmin(request, env);
      if (isAdminDashboard && !admin) {
        const loginUrl = new URL("/admin/login/", url);
        return env.ASSETS ? env.ASSETS.fetch(new Request(loginUrl, { method: "GET", headers: request.headers })) : Response.redirect(loginUrl, 302);
      }
      if (isAdminLogin && admin) return Response.redirect(new URL("/admin/", url), 302);
      if (isAdminDashboard && admin && url.pathname !== "/admin/") return Response.redirect(new URL("/admin/", url), 302);
    }
    if (url.pathname === "/obpay/webhook" && request.method === "POST") {
      try { return await handleObpayWebhook(request, env); }
      catch (error) { console.error("ObPay webhook handler error:", error); return json({ error: "Webhook processing failed." }, 503); }
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        return await authApi(request, env, url);
      } catch (error) {
        console.error("Investor authentication request failed:", error);
        return json({ error: "The account service encountered an unexpected error. Please try again shortly." }, 500);
      }
    }

    if (url.pathname === "/health") {
      try {
        if (!env.DB) throw new Error("D1 binding is missing");
        const result = await env.DB.prepare("SELECT 1 AS ok").first();
        if (result?.ok !== 1) throw new Error("D1 health query failed");
        return json({ status: "ok", service: "lifeline-care-supply", database: "connected", environment: "production" });
      } catch {
        return json({ status: "degraded", service: "lifeline-care-supply", database: "unavailable" }, 503);
      }
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "API route not implemented yet." }, 404);
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Lifeline Care Supply is being prepared.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
    });
  }
};
