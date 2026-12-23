import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './public/config.js';
import { BLOCKED_WORDS } from './public/words.js';
import './public/style.css';

const app = document.querySelector('#app');
const configured =
  /^https:\/\//.test(SUPABASE_URL) &&
  !SUPABASE_URL.includes('YOUR_') &&
  SUPABASE_ANON_KEY.length > 30 &&
  !SUPABASE_ANON_KEY.includes('YOUR_');

let supabase, adminSupabase, memberSupabase, user = null, profile = null;
let activeSessionSlot = 'member';
const ACTIVE_SESSION_SLOT_KEY = 'rotp-active-session-slot';
let activeRoom = 'general', msgSub = null, lockTimer = null;
let lockCheckRunning = false;
let messages = [], rooms = [], banned = false, lockState = false;

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const roleName = role => ({
  leader: 'Leader', admin: 'Administrator', member: 'Citizen'
}[role] || 'Citizen');

const safeError = error =>
  error?.message || 'Something went wrong. Please try again.';

async function recordLoginHistory(userId, eventType) {
  if (!userId || !['login_success', 'logout'].includes(eventType)) return;

  try {
    const reportedUserAgent =
      typeof navigator !== 'undefined' ? String(navigator.userAgent || '').slice(0, 500) : '';

    const { error } = await supabase.from('login_history').insert({
      user_id: userId,
      event_type: eventType,
      user_agent: reportedUserAgent
    });

    if (error) console.warn('Login history event could not be saved:', error.message);
  } catch (error) {
    console.warn('Login history event could not be saved:', error);
  }
}

const notice = message => {
  const el = document.querySelector('#notice');
  if (el) el.textContent = message;
};


function clientForSlot(slot) {
  return slot === 'admin' ? adminSupabase : memberSupabase;
}

function setActiveSessionSlot(slot) {
  activeSessionSlot = slot === 'admin' ? 'admin' : 'member';
  supabase = clientForSlot(activeSessionSlot);
  try {
    localStorage.setItem(ACTIVE_SESSION_SLOT_KEY, activeSessionSlot);
  } catch {
    // The current page still works if browser storage is unavailable.
  }
}

async function switchSessionSlot(slot) {
  const nextSlot = slot === 'admin' ? 'admin' : 'member';
  if (nextSlot === activeSessionSlot) return;

  await clearRoomSubscription();
  setActiveSessionSlot(nextSlot);

  const { data: { session }, error } = await supabase.auth.getSession();
  if (error) throw error;

  if (session) {
    await loadApp();
  } else {
    user = null;
    profile = null;
    authView(`Sign in to your ${nextSlot === 'admin' ? 'Admin' : 'Member'} account.`);
  }
}

function bindAuthEvents(client) {
  client.auth.onAuthStateChange(event => {
    // An inactive account's auth events must never replace the active screen.
    if (client !== supabase) return;

    if (event === 'PASSWORD_RECOVERY') {
      showPasswordResetView();
    }

    if (event === 'SIGNED_OUT') {
      user = null;
      profile = null;
      clearRoomSubscription();
      authView();
    }
  });
}

/* ---------------- MODERATION ---------------- */

const ADDRESS_PATTERNS = [
  /\bP\.?\s*O\.?\s*Box\s*#?\s*\d+[A-Z0-9-]*\b/gi,
  /\bRural\s+Route\s+#?\s*\d+\s+Box\s+#?\s*\d+[A-Z0-9-]*\b/gi,
  /\bRR\s+#?\s*\d+\s+Box\s+#?\s*\d+[A-Z0-9-]*\b/gi,
  /\b\d{1,6}[A-Z]?(?:-\d{1,6})?\s+(?:(?:N|S|E|W|NE|NW|SE|SW)\.?\s+)?(?:[A-Z0-9.'’-]+\s+){0,5}(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Drive|Dr\.?|Lane|Ln\.?|Court|Ct\.?|Circle|Cir\.?|Way|Place|Pl\.?|Terrace|Ter\.?|Parkway|Pkwy\.?|Highway|Hwy\.?|Trail|Trl\.?|Loop)\b(?:\s*,?\s*(?:Apt\.?|Apartment|Unit|Suite|Ste\.?|#)\s*[A-Z0-9-]+)?/gi
];

const PROFANITY = [
  ...BLOCKED_WORDS,
  'dick', 'prick', 'piss', 'crap', 'pussy', 'slut', 'whore'
].map(x => String(x).toLowerCase());

const INSULTS = [
  'idiot', 'moron', 'loser', 'worthless', 'pathetic',
  'freak', 'stupid', 'dumb'
];

function findAddressMatches(value) {
  const matches = [];
  for (const pattern of ADDRESS_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of String(value ?? '').matchAll(pattern)) {
      if (match[0]) {
        matches.push({
          start: match.index,
          end: match.index + match[0].length
        });
      }
    }
  }

  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];

  for (const item of matches) {
    const last = merged[merged.length - 1];
    if (last && item.start <= last.end) {
      last.end = Math.max(last.end, item.end);
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

function containsAddress(value) {
  return findAddressMatches(value).length > 0;
}

function normalizedWords(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[430157]/g, c => ({
      '4': 'a', '3': 'e', '0': 'o',
      '1': 'i', '5': 's', '7': 't'
    }[c]))
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function containsProfanity(value) {
  const raw = String(value ?? '').toLowerCase();
  const normalized = normalizedWords(value);
  const compact = normalized.replace(/\s/g, '');

  if (/di[%$#@!]+/.test(raw)) return true;

  return PROFANITY.some(word => {
    const safe = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const spaced = new RegExp(`(^|\\s)${safe}(?=\\s|$)`, 'i');
    return spaced.test(normalized) || compact.includes(word);
  });
}

function containsTargetedHarassment(value) {
  const text = normalizedWords(value);

  if (/\bi hate you\b/.test(text)) return true;
  if (/\byou are (a )?(idiot|moron|loser|worthless|pathetic|freak|stupid|dumb)\b/.test(text)) return true;
  if (/\byoure (an? )?(idiot|moron|loser|worthless|pathetic|freak|stupid|dumb)\b/.test(text)) return true;
  if (/\b(nobody likes you|everyone hates you|shut up you)\b/.test(text)) return true;

  return false;
}

function containsThreat(value) {
  const text = normalizedWords(value);

  return [
    /\bi will (hurt|attack|kill) you\b/,
    /\bi am going to (hurt|attack|kill) you\b/,
    /\bim going to (hurt|attack|kill) you\b/,
    /\byou should be (hurt|attacked|killed)\b/,
    /\bi will find you and\b/
  ].some(pattern => pattern.test(text));
}

function containsPrivateInfo(value) {
  const text = String(value ?? '');

  const email = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
  const phone = /(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}/;
  const card = /\b(?:\d[ -]*?){13,19}\b/;

  return email.test(text) || phone.test(text) || card.test(text);
}

function moderateMessage(value) {
  const body = String(value ?? '').trim();

  if (!body) return 'Write a message first.';
  if (body.length > 1500) return 'Messages cannot exceed 1,500 characters.';
  if (containsAddress(body)) return 'Message blocked: it appears to contain a physical address.';
  if (containsPrivateInfo(body)) return 'Message blocked: it may contain private contact or financial information.';
  if (containsThreat(body)) return 'Message blocked: threats are not allowed.';
  if (containsTargetedHarassment(body)) return 'Message blocked: targeted harassment is not allowed.';
  if (containsProfanity(body)) return 'Message blocked: profanity is not allowed.';

  const words = body.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length >= 8 && new Set(words).size <= 2) {
    return 'Message blocked: repeated-word spam is not allowed.';
  }
  if (/(.)\1{9,}/i.test(body)) {
    return 'Message blocked: repeated-character spam is not allowed.';
  }
  if (/(https?:\/\/|www\.)/i.test(body)) {
    return 'Message blocked: links are not allowed in public messages.';
  }

  return '';
}

function filterText(value) {
  let result = String(value ?? '');

  const addresses = findAddressMatches(result);
  for (const match of addresses.reverse()) {
    result =
      result.slice(0, match.start) +
      '[ADDRESS HIDDEN]' +
      result.slice(match.end);
  }

  for (const word of PROFANITY) {
    if (!word) continue;
    const safe = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(
      new RegExp(`\\b${safe}\\b`, 'gi'),
      match => '•'.repeat(Math.min(match.length, 8))
    );
  }

  return result;
}

/* ---------------- LOCKDOWN ---------------- */

async function getLockdownStatus() {
  const { data, error } = await supabase.rpc('get_site_lockdown_status');
  if (error) throw error;
  return Boolean(data);
}

async function clearRoomSubscription() {
  if (msgSub) {
    await supabase.removeChannel(msgSub);
    msgSub = null;
  }
}

function stopLockPolling() {
  if (lockTimer) {
    clearInterval(lockTimer);
    lockTimer = null;
  }
}

async function checkLockdown() {
  if (lockCheckRunning || !supabase) return;
  lockCheckRunning = true;

  try {
    const locked = await getLockdownStatus();

    if (locked === lockState) return;

    lockState = locked;

    if (locked) {
      await clearRoomSubscription();
      renderLockdown();
    } else {
      if (document.querySelector('#unlockForm') ||
          document.querySelector('#lockdownScreen')) {
        await loadApp();
      }
    }
  } catch (error) {
    console.error('Lockdown status check failed:', error);
  } finally {
    lockCheckRunning = false;
  }
}

function startLockPolling() {
  if (lockTimer) return;

  lockTimer = setInterval(checkLockdown, 3500);
}

function renderLockdown() {
  app.innerHTML = `
    <main id="lockdownScreen" class="auth-shell"
      style="min-height:100vh;display:grid;place-items:center;text-align:center;background:#080808;color:white;padding:24px">
      <section>
        <h1 style="font-size:clamp(2rem,7vw,4rem);letter-spacing:.08em;margin-bottom:12px">
          SECURITY BREACH
        </h1>
        <h2 style="font-size:clamp(1.2rem,4vw,2rem);letter-spacing:.12em;color:#ff5555">
          TEMPORARY LOCK IN PLACE
        </h2>

        ${profile?.role === 'admin' ? `
          <form id="unlockForm" style="margin:36px auto 0;max-width:320px">
            <p>Administrator verification</p>
            <input id="unlockCode" type="password" inputmode="numeric"
              autocomplete="off" placeholder="Enter unlock code"
              maxlength="64" required
              style="width:100%;padding:14px;margin:10px 0">
            <button class="primary full" id="unlockButton" type="submit">
              Unlock Republic
            </button>
            <p id="lockNotice" class="notice"></p>
          </form>
        ` : user ? `
          <p style="margin-top:28px">The Republic is temporarily unavailable.</p>
        ` : `
          <p style="margin-top:28px">The Republic is temporarily unavailable.</p>
          <button class="primary" id="adminSignIn" type="button"
            style="margin-top:18px">Administrator sign in</button>
        `}
      </section>
    </main>
  `;

  document.querySelector('#adminSignIn')?.addEventListener('click', () => {
    authView('Sign in with the Administrator account to unlock the Republic.');
  });

  if (profile?.role === 'admin') {
    document.querySelector('#unlockForm').onsubmit = async event => {
      event.preventDefault();

      const button = document.querySelector('#unlockButton');
      const code = document.querySelector('#unlockCode').value;

      if (!code.trim()) return;

      button.disabled = true;
      document.querySelector('#lockNotice').textContent = 'Verifying...';

      try {
        const { error } = await supabase.rpc('unlock_site_lockdown', {
          p_code: code
        });

        if (error) throw error;

        document.querySelector('#lockNotice').textContent =
          'Unlock accepted. Checking site status...';

        await checkLockdown();
      } catch (error) {
        document.querySelector('#lockNotice').textContent =
          safeError(error);
        button.disabled = false;
      }
    };
  }
}

async function activateLockdown() {
  if (profile?.role !== 'admin') {
    alert('Only the Administrator can activate lockdown.');
    return;
  }

  const confirmed = confirm(
    'Activate emergency lockdown? Everyone will see the security screen until the Administrator unlocks it.'
  );

  if (!confirmed) return;

  try {
    const { error } = await supabase.rpc('activate_site_lockdown');
    if (error) throw error;

    lockState = true;
    await clearRoomSubscription();
    renderLockdown();
  } catch (error) {
    alert(safeError(error));
  }
}

/* ---------------- AUTHENTICATION ---------------- */

function authView(message = '') {
  app.innerHTML = `
    <main class="auth-shell">
      <section class="brand">
        <div class="seal">✦</div>
        <p class="eyebrow">A COMMUNITY BUILT BY ITS PEOPLE</p>
        <h1>THE REPUBLIC<br>OF THE PEOPLE</h1>
        <p class="muted">A place to speak, connect, and participate.</p>
      </section>
      <section class="auth-card">
        <div class="tabs">
          <button class="tab active" id="loginTab" type="button">Sign in</button>
          <button class="tab" id="signupTab" type="button">Create account</button>
        </div>
        <label id="sessionSlotLabel">Sign-in account
          <select id="sessionSlot">
            <option value="member" ${activeSessionSlot === 'member' ? 'selected' : ''}>Member account</option>
            <option value="admin" ${activeSessionSlot === 'admin' ? 'selected' : ''}>Admin account</option>
          </select>
        </label>
        <form id="authForm">
          <label>Email<input type="email" id="email" required autocomplete="email"></label>
          <label id="usernameLabel" hidden>
            Username<input id="username" maxlength="24" minlength="3" autocomplete="username">
          </label>
          <label>Password<input type="password" id="password" minlength="8" required autocomplete="current-password"></label>
          <button class="primary full" type="submit" id="authSubmit">Sign in</button>
        </form>
        <button class="quiet full" id="forgotPassword" type="button">Forgot password?</button>
        <p id="notice" class="notice">${esc(message)}</p>
        <p class="tiny muted">Be respectful. Never share passwords, home addresses, or private information.</p>
      </section>
    </main>`;

  let mode = 'login';

  const setMode = next => {
    mode = next;
    document.querySelector('#loginTab').classList.toggle('active', mode === 'login');
    document.querySelector('#signupTab').classList.toggle('active', mode === 'signup');
    document.querySelector('#usernameLabel').hidden = mode !== 'signup';
    document.querySelector('#password').autocomplete =
      mode === 'signup' ? 'new-password' : 'current-password';
    document.querySelector('#authSubmit').textContent =
      mode === 'login' ? 'Sign in' : 'Create account';
    document.querySelector('#forgotPassword').hidden = mode !== 'login';
    document.querySelector('#sessionSlotLabel').hidden = mode === 'signup';

    if (mode === 'signup') {
      setActiveSessionSlot('member');
      document.querySelector('#sessionSlot').value = 'member';
    } else {
      document.querySelector('#sessionSlot').value = activeSessionSlot;
    }
  };

  document.querySelector('#sessionSlot').onchange = async event => {
    try {
      await switchSessionSlot(event.target.value);
    } catch (error) {
      notice(safeError(error));
    }
  };

  document.querySelector('#loginTab').onclick = () => setMode('login');
  document.querySelector('#signupTab').onclick = () => setMode('signup');

  document.querySelector('#forgotPassword').onclick = async () => {
    const email = document.querySelector('#email').value.trim();

    if (!email) {
      notice('Enter your email address first.');
      document.querySelector('#email').focus();
      return;
    }

    const button = document.querySelector('#forgotPassword');
    button.disabled = true;
    notice('Sending password reset email...');

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: window.location.origin
      });
      if (error) throw error;
      notice('If an account exists for that email, a reset email has been sent.');
    } catch (error) {
      notice(safeError(error));
    } finally {
      button.disabled = false;
    }
  };

  document.querySelector('#authForm').onsubmit = async event => {
    event.preventDefault();

    const button = document.querySelector('#authSubmit');
    button.disabled = true;
    notice('Please wait...');

    const email = document.querySelector('#email').value.trim();
    const password = document.querySelector('#password').value;
    const selectedSlot = mode === 'signup'
      ? 'member'
      : document.querySelector('#sessionSlot').value;

    try {
      setActiveSessionSlot(selectedSlot);

      if (mode === 'signup') {
        const username = document.querySelector('#username').value.trim();
        if (username.length < 3) {
          throw new Error('Username must be at least 3 characters.');
        }

        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: { data: { username } }
        });

        if (error) throw error;

        if (data.session) {
          await loadApp();
        } else {
          notice('Account created. Check your email to confirm, then sign in.');
        }
      } else {
        const { data, error } = await supabase.auth.signInWithPassword({
          email, password
        });
        if (error) throw error;

        const signedInUser = data.user || data.session?.user;
        if (!signedInUser) throw new Error('Sign-in succeeded, but no user was returned.');

        const { data: accountProfile, error: accountProfileError } = await supabase
          .from('profiles')
          .select('role')
          .eq('id', signedInUser.id)
          .single();

        if (accountProfileError) throw accountProfileError;

        const expectedSlot = accountProfile.role === 'admin' ? 'admin' : 'member';
        if (expectedSlot !== selectedSlot) {
          await supabase.auth.signOut({ scope: 'local' });
          throw new Error(
            accountProfile.role === 'admin'
              ? 'That is the Admin account. Choose Admin account in the sign-in selector.'
              : 'That is not an Admin account. Choose Member account in the sign-in selector.'
          );
        }

        await recordLoginHistory(signedInUser.id, 'login_success');
        await loadApp();
      }
    } catch (error) {
      notice(safeError(error));
    } finally {
      button.disabled = false;
    }
  };
}

function showPasswordResetView() {
  app.innerHTML = `
    <main class="auth-shell">
      <section class="auth-card">
        <h2>Choose a new password</h2>
        <form id="resetPasswordForm">
          <label>New password
            <input type="password" id="newPassword" minlength="8"
              autocomplete="new-password" required>
          </label>
          <button class="primary full" type="submit" id="resetSubmit">
            Update password
          </button>
        </form>
        <p id="notice" class="notice"></p>
      </section>
    </main>`;

  document.querySelector('#resetPasswordForm').onsubmit = async event => {
    event.preventDefault();

    const button = document.querySelector('#resetSubmit');
    const password = document.querySelector('#newPassword').value;
    button.disabled = true;

    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      await loadApp();
    } catch (error) {
      notice(safeError(error));
      button.disabled = false;
    }
  };
}

/* ---------------- APP LOADING ---------------- */

async function loadApp() {
  const {
    data: { session },
    error: sessionError
  } = await supabase.auth.getSession();

  if (sessionError) throw sessionError;

  user = session?.user ?? null;

  // Check lockdown before deciding whether to show authentication or chat.
  lockState = await getLockdownStatus();

  if (lockState) {
    if (user) {
      const { data: currentProfile } = await supabase
        .from('profiles')
        .select('id,username,role')
        .eq('id', user.id)
        .single();

      profile = currentProfile || null;
    } else {
      profile = null;
    }

    await clearRoomSubscription();
    renderLockdown();
    return;
  }

  if (!user) {
    profile = null;
    authView();
    return;
  }

  const { data: currentProfile, error: profileError } = await supabase
    .from('profiles')
    .select('id,username,role')
    .eq('id', user.id)
    .single();

  if (profileError) throw profileError;
  profile = currentProfile;

  await getRooms();

  const { data: banRecord, error: banError } = await supabase
    .from('bans')
    .select('user_id')
    .eq('user_id', user.id)
    .maybeSingle();

  if (banError) throw banError;
  banned = Boolean(banRecord);

  await renderShell();
  await loadMessages();
  subscribeToRoom();
}

async function getRooms() {
  const { data, error } = await supabase
    .from('rooms')
    .select('slug,name,created_at')
    .order('created_at');

  if (error) throw error;
  rooms = data || [];

  if (!rooms.some(room => room.slug === activeRoom)) {
    activeRoom = rooms[0]?.slug || 'general';
  }
}

/* ---------------- MAIN CHAT SCREEN ---------------- */

async function renderShell() {
  const governmentRole =
    profile.role === 'leader' || profile.role === 'admin';

  app.innerHTML = `
    <div class="layout">
      <aside class="sidebar">
        <div class="brand-small">
          <div class="mini-seal">✦</div>
          <div><b>THE REPUBLIC</b><small>OF THE PEOPLE</small></div>
        </div>
        <div class="section-label">COMMUNITY</div>
        <nav id="roomList">
          ${rooms.map(room => `
            <button class="room ${room.slug === activeRoom ? 'selected' : ''}"
              data-room="${esc(room.slug)}" type="button">
              <span>#</span>${esc(room.name)}
            </button>
          `).join('')}
        </nav>
        <div class="side-bottom">
          <div class="section-label">YOUR ACCOUNT</div>
          <div class="user-mini">
            <div class="avatar">${esc((profile.username || 'C')[0].toUpperCase())}</div>
            <div class="user-meta">
              <b>${esc(profile.username)}</b>
              <small>${roleName(profile.role)} · ${activeSessionSlot === 'admin' ? 'Admin session' : 'Member session'}</small>
            </div>
          </div>
          <button class="quiet full" id="signout" type="button">Sign out</button>
        </div>
      </aside>

      <main class="chat">
        <header class="topbar">
          <div>
            <div class="crumb">REPUBLIC / COMMUNITY</div>
            <h2 id="roomTitle"># ${esc(rooms.find(r => r.slug === activeRoom)?.name || activeRoom)}</h2>
          </div>
          <div class="top-actions">
            <span class="online-pill"><i></i> Live chat</span>
            <button class="quiet" id="switchAccount" type="button">Switch account</button>
            <button class="quiet" id="safetyBtn" type="button">Safety</button>
          </div>
        </header>

        <div class="welcome">
          <div>
            <span class="eyebrow">PUBLIC SQUARE</span>
            <h3>Welcome to the conversation.</h3>
            <p>Keep it thoughtful. Treat every citizen with respect.</p>
          </div>
        </div>

        <section class="messages" id="messages" aria-live="polite"></section>

        <div class="composer-wrap">
          <div id="notice" class="notice"></div>
          ${banned ? '<p class="notice">Your account is currently banned from sending messages.</p>' : ''}
          <form id="sendForm" class="composer">
            <textarea id="messageInput" maxlength="1500" rows="1"
              placeholder="${banned ? 'Messaging is disabled for this account' : `Message #${esc(activeRoom)}`}"
              ${banned ? 'disabled' : ''} required></textarea>
            <button class="send" aria-label="Send message" ${banned ? 'disabled' : ''}>➤</button>
          </form>
          <div class="composer-foot">
            <span>Enter to send · Shift + Enter for a new line</span>
            <span id="charCount">0 / 1500</span>
          </div>
        </div>
      </main>

      <aside class="rightbar">
        <div class="right-head">THE REPUBLIC</div>
        <div class="right-card">
          <div class="crest">✦</div>
          <h3>One community.</h3>
          <p>Three equal Leaders oversee the Republic. One Administrator supports the community and is accountable to its Leaders.</p>
        </div>
        <div class="right-card">
          <h4>COMMUNITY RULES</h4>
          <ul>
            <li>Respect other members.</li>
            <li>No harassment or threats.</li>
            <li>Don't share private information.</li>
            <li>Keep spam out of the square.</li>
          </ul>
        </div>
        <div class="right-card">
          <h4>SAFETY TOOLS</h4>
          <p>Messages are checked for profanity, harassment, threats, spam, private information, and recognizable addresses.</p>
          <button class="quiet full" id="reportInfo" type="button">How reporting works</button>
        </div>
        <div class="right-card" id="govCard">
          <h4>GOVERNMENT</h4>
          <p>Role: <b>${roleName(profile.role)}</b></p>
          <p class="tiny muted">Decisions require all three Leaders. The Administrator may veto an approved decision; the Leaders can override with a fresh unanimous vote.</p>
          ${governmentRole ? '<button class="quiet full" id="openGov" type="button">Open government desk</button>' : ''}
          ${profile.role === 'admin' ? '<button class="quiet full" id="activateLock" type="button">Activate emergency lockdown</button>' : ''}
        </div>
      </aside>
    </div>`;

  document.querySelectorAll('[data-room]').forEach(button => {
    button.onclick = async () => {
      if (button.dataset.room === activeRoom) return;

      activeRoom = button.dataset.room;

      document.querySelectorAll('[data-room]').forEach(item =>
        item.classList.toggle('selected', item === button)
      );

      document.querySelector('#roomTitle').textContent =
        '# ' + (rooms.find(r => r.slug === activeRoom)?.name || activeRoom);

      document.querySelector('#messageInput').placeholder =
        banned ? 'Messaging is disabled for this account' : 'Message #' + activeRoom;

      await clearRoomSubscription();
      await loadMessages();
      subscribeToRoom();
    };
  });

  document.querySelector('#switchAccount').onclick = async () => {
    const nextSlot = activeSessionSlot === 'admin' ? 'member' : 'admin';
    try {
      await switchSessionSlot(nextSlot);
    } catch (error) {
      alert(safeError(error));
    }
  };

  document.querySelector('#signout').onclick = async () => {
    await clearRoomSubscription();
    await recordLoginHistory(user?.id, 'logout');

    const { error } = await supabase.auth.signOut({ scope: 'local' });
    if (error) notice(safeError(error));

    user = null;
    profile = null;
    authView();
  };

  document.querySelector('#safetyBtn').onclick = () =>
    alert('Do not post private information, home addresses, threats, or targeted insults. Use the report button to alert the Leaders.');

  document.querySelector('#reportInfo').onclick = () =>
    alert('Use the ⚑ Report button under a message and explain the rule violation. Reports are visible to the Leaders.');

  document.querySelector('#openGov')?.addEventListener('click', openGovernmentDesk);
  document.querySelector('#activateLock')?.addEventListener('click', activateLockdown);

  const input = document.querySelector('#messageInput');

  input.oninput = () => {
    document.querySelector('#charCount').textContent =
      `${input.value.length} / 1500`;
  };

  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      document.querySelector('#sendForm').requestSubmit();
    }
  };

  document.querySelector('#sendForm').onsubmit = async event => {
    event.preventDefault();

    const body = input.value.trim();
    if (!body || banned) return;

    const moderationError = moderateMessage(body);
    if (moderationError) {
      notice(moderationError);
      return;
    }

    const button = event.submitter;
    button.disabled = true;

    try {
      const { error } = await supabase.from('messages').insert({
        room_slug: activeRoom,
        user_id: user.id,
        body
      });

      if (error) throw error;

      input.value = '';
      document.querySelector('#charCount').textContent = '0 / 1500';
      notice('');
    } catch (error) {
      notice(safeError(error));
    } finally {
      button.disabled = false;
    }
  };
}

/* ---------------- MESSAGES ---------------- */

async function loadMessages() {
  const { data, error } = await supabase
    .from('messages')
    .select('id,body,created_at,user_id,profiles(username,role)')
    .eq('room_slug', activeRoom)
    .order('created_at', { ascending: false })
    .limit(100);

  if (error) {
    notice(safeError(error));
    return;
  }

  messages = (data || []).reverse();
  renderMessages();
}

function renderMessages() {
  const box = document.querySelector('#messages');
  if (!box) return;

  box.innerHTML = messages.map(message => {
    const own = message.user_id === user.id;
    const canDelete = own || profile.role === 'admin';
    const time = new Date(message.created_at).toLocaleTimeString([], {
      hour: 'numeric', minute: '2-digit'
    });
    const safeBody = esc(filterText(message.body)).replace(/\n/g, '<br>');

    return `
      <article class="message" data-id="${esc(message.id)}">
        <div class="avatar">${esc((message.profiles?.username || '?')[0].toUpperCase())}</div>
        <div class="msg-content">
          <div class="msg-head">
            <b>${esc(message.profiles?.username || 'Citizen')}</b>
            <span class="role-tag ${message.profiles?.role === 'leader' ? 'leader' : ''}">
              ${roleName(message.profiles?.role)}
            </span>
            <time>${esc(time)}</time>
          </div>
          <p class="msg-body">${safeBody}</p>
          <div class="msg-actions">
            ${own ? '' : `<button class="text-btn report" data-id="${esc(message.id)}" type="button">⚑ Report</button>`}
            ${canDelete ? `<button class="text-btn delete-message" data-id="${esc(message.id)}" type="button">Delete</button>` : ''}
          </div>
        </div>
      </article>`;
  }).join('') || `
    <div class="empty">
      <div>✦</div><b>The square is quiet.</b><p>Start the conversation.</p>
    </div>`;

  box.querySelectorAll('.delete-message').forEach(button => {
    button.onclick = async () => {
      const message = messages.find(item => item.id === button.dataset.id);
      if (!message) return;

      if (!confirm('Delete this message? This cannot be undone.')) return;

      button.disabled = true;

      try {
        const { error } = await supabase
          .from('messages')
          .delete()
          .eq('id', message.id);

        if (error) throw error;

        messages = messages.filter(item => item.id !== message.id);
        renderMessages();
        notice('Message deleted.');
      } catch (error) {
        alert(safeError(error));
        button.disabled = false;
      }
    };
  });

  box.querySelectorAll('.report').forEach(button => {
    button.onclick = async () => {
      const reason = prompt('Why are you reporting this message? (3–500 characters)');
      if (!reason?.trim()) return;

      if (reason.trim().length < 3 || reason.trim().length > 500) {
        alert('Your report must be between 3 and 500 characters.');
        return;
      }

      const { error } = await supabase.from('reports').insert({
        message_id: button.dataset.id,
        reporter_id: user.id,
        reason: reason.trim()
      });

      if (error) {
        alert(error.code === '23505'
          ? 'You have already reported this message.'
          : safeError(error));
      } else {
        alert('Report sent to the Leaders. Thank you.');
      }
    };
  });

  box.scrollTop = box.scrollHeight;
}

function subscribeToRoom() {
  msgSub = supabase.channel(`messages-${activeRoom}`)
    .on('postgres_changes', {
      event: 'INSERT',
      schema: 'public',
      table: 'messages',
      filter: `room_slug=eq.${activeRoom}`
    }, async payload => {
      const { data, error } = await supabase
        .from('messages')
        .select('id,body,created_at,user_id,profiles(username,role)')
        .eq('id', payload.new.id)
        .single();

      if (!error && data && !messages.some(m => m.id === data.id)) {
        messages.push(data);
        messages.sort((a, b) =>
          new Date(a.created_at) - new Date(b.created_at)
        );
        if (messages.length > 100) messages = messages.slice(-100);
        renderMessages();
      }
    }).subscribe();
}

/* ---------------- GOVERNMENT DESK ---------------- */

async function openGovernmentDesk() {
  const card = document.querySelector('#govCard');
  if (!card) return;

  card.innerHTML = '<h4>GOVERNMENT DESK</h4><p>Loading...</p>';

  try {
    const [
      { data: decisions, error: decisionsError },
      { data: reports, error: reportsError },
      { data: members, error: membersError },
      { data: loginHistory, error: loginHistoryError }
    ] = await Promise.all([
      supabase.from('government_decisions')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(30),

      profile.role === 'leader'
        ? supabase.from('reports')
            .select('id,reason,status,created_at,messages(body,profiles(username))')
            .eq('status', 'open')
            .order('created_at', { ascending: false })
            .limit(20)
        : Promise.resolve({ data: [], error: null }),

      profile.role === 'leader' || profile.role === 'admin'
        ? supabase.from('profiles').select('id,username,role').order('username')
        : Promise.resolve({ data: [], error: null }),

      profile.role === 'admin'
        ? supabase.from('login_history')
            .select('id,user_id,event_type,user_agent,created_at,profiles(username,role)')
            .order('created_at', { ascending: false })
            .limit(100)
        : Promise.resolve({ data: [], error: null })
    ]);

    if (decisionsError) throw decisionsError;
    if (reportsError) throw reportsError;
    if (membersError) throw membersError;
    if (loginHistoryError) throw loginHistoryError;

    card.innerHTML = `
      <h4>GOVERNMENT DESK</h4>
      <p class="tiny muted">
        All three Leaders must vote. The Administrator may veto an approved
        decision. A veto requires a new unanimous vote to override.
      </p>

      ${profile.role === 'admin' ? `
        <h4>ADMIN LOGIN HISTORY</h4>
        <p class="tiny muted">
          Shows successful sign-ins and sign-outs recorded by ROTP. Browser details
          are reported by the member's browser and may not be exact. Failed sign-in
          attempts and older events from before this feature are not included.
          Passwords and IP addresses are never displayed here.
        </p>
        <label>Filter by account
          <select id="loginHistoryFilter">
            <option value="all">All accounts</option>
            ${(members || []).map(member =>
              `<option value="${esc(member.id)}">${esc(member.username)} · ${esc(roleName(member.role))}</option>`
            ).join('')}
          </select>
        </label>
        <div id="loginHistoryList">
          ${(loginHistory || []).map(renderLoginHistoryRow).join('') ||
            '<p class="tiny muted">No login events recorded yet. New events will appear here.</p>'}
        </div>
        <button class="quiet full" id="refreshLoginHistory" type="button">Refresh login history</button>
      ` : ''}

      ${profile.role === 'leader' ? `
        <form id="proposalForm" class="gov-form">
          <label>Decision title<input id="decisionTitle" maxlength="120" required></label>
          <label>Type
            <select id="decisionType">
              <option value="law">Community rule</option>
              <option value="admin_change">Administrator change</option>
              <option value="other">Other</option>
              <option value="member_ban">Member ban</option>
            </select>
          </label>
          <label>Details<textarea id="decisionDetails" maxlength="2000" required></textarea></label>
          <div id="banFields" hidden>
            <label>Member to ban
              <select id="targetUser">
                ${(members || []).filter(m => m.id !== user.id).map(m =>
                  `<option value="${esc(m.id)}">${esc(m.username)}</option>`
                ).join('')}
              </select>
            </label>
            <label>Ban reason<input id="banReason" maxlength="500"></label>
          </div>
          <button class="primary full" type="submit">Propose decision</button>
        </form>
      ` : ''}

      <h4>DECISIONS</h4>
      <div id="decisionList">
        ${(decisions || []).map(renderDecision).join('') ||
          '<p class="tiny muted">No decisions yet.</p>'}
      </div>

      ${profile.role === 'leader' ? `
        <h4>OPEN REPORTS</h4>
        <div>
          ${(reports || []).map(report => `
            <div class="gov-item">
              <p><b>${esc(report.messages?.profiles?.username || 'Member')}</b>: ${esc(report.reason)}</p>
              <p class="tiny">${esc(report.messages?.body || 'Message unavailable')}</p>
              <button class="text-btn report-status" data-id="${esc(report.id)}" data-status="reviewed">Mark reviewed</button>
              <button class="text-btn report-status" data-id="${esc(report.id)}" data-status="dismissed">Dismiss</button>
            </div>
          `).join('') || '<p class="tiny muted">No open reports.</p>'}
        </div>
      ` : ''}

      <button class="quiet full" id="closeGov" type="button">Close government desk</button>
    `;

    document.querySelector('#closeGov').onclick = () => renderShell();

    const loginHistoryFilter = document.querySelector('#loginHistoryFilter');
    const loginHistoryList = document.querySelector('#loginHistoryList');
    const renderFilteredLoginHistory = () => {
      if (!loginHistoryList) return;
      const selectedUser = loginHistoryFilter?.value || 'all';
      const filtered = selectedUser === 'all'
        ? (loginHistory || [])
        : (loginHistory || []).filter(item => item.user_id === selectedUser);
      loginHistoryList.innerHTML = filtered.map(renderLoginHistoryRow).join('') ||
        '<p class="tiny muted">No recorded events for this account.</p>';
    };
    loginHistoryFilter?.addEventListener('change', renderFilteredLoginHistory);
    document.querySelector('#refreshLoginHistory')?.addEventListener('click', openGovernmentDesk);

    const typeSelect = document.querySelector('#decisionType');
    typeSelect?.addEventListener('change', () => {
      document.querySelector('#banFields').hidden =
        typeSelect.value !== 'member_ban';
    });

    document.querySelector('#proposalForm')
      ?.addEventListener('submit', submitProposal);

    document.querySelectorAll('.vote-decision').forEach(button => {
      button.onclick = async () => {
        button.disabled = true;
        try {
          const { error } = await supabase.rpc('leader_vote', {
            p_decision: button.dataset.id
          });
          if (error) throw error;
          await openGovernmentDesk();
        } catch (error) {
          alert(safeError(error));
          button.disabled = false;
        }
      };
    });

    document.querySelectorAll('.veto-decision').forEach(button => {
      button.onclick = async () => {
        const reason = prompt('Why are you vetoing this decision?');
        if (!reason?.trim()) return;

        button.disabled = true;

        try {
          const { error } = await supabase.rpc('admin_veto', {
            p_decision: button.dataset.id,
            p_reason: reason.trim()
          });
          if (error) throw error;
          await openGovernmentDesk();
        } catch (error) {
          alert(safeError(error));
          button.disabled = false;
        }
      };
    });

    document.querySelectorAll('.report-status').forEach(button => {
      button.onclick = async () => {
        button.disabled = true;

        const { error } = await supabase
          .from('reports')
          .update({ status: button.dataset.status })
          .eq('id', button.dataset.id);

        if (error) {
          alert(safeError(error));
          button.disabled = false;
        } else {
          await openGovernmentDesk();
        }
      };
    });

  } catch (error) {
    card.innerHTML = `
      <h4>GOVERNMENT DESK</h4>
      <p class="notice">${esc(safeError(error))}</p>
      <button class="quiet full" id="closeGov" type="button">Close</button>
    `;
    document.querySelector('#closeGov').onclick = () => renderShell();
  }
}

function renderLoginHistoryRow(item) {
  const username = item.profiles?.username || 'Unknown account';
  const role = roleName(item.profiles?.role);
  const eventLabel = item.event_type === 'login_success'
    ? 'Successful sign-in'
    : 'Signed out';
  const timestamp = new Date(item.created_at).toLocaleString();
  const browser = String(item.user_agent || 'Not provided');

  return `
    <div class="gov-item">
      <p><b>${esc(username)}</b> <span class="role-tag">${esc(role)}</span></p>
      <p>${esc(eventLabel)}</p>
      <p class="tiny muted">${esc(timestamp)}</p>
      <details>
        <summary class="tiny">Reported browser/device details</summary>
        <p class="tiny">${esc(browser)}</p>
      </details>
    </div>`;
}

function renderDecision(decision) {
  const approvals = Array.isArray(decision.leader_approvals)
    ? decision.leader_approvals.length : 0;

  const canVote =
    profile.role === 'leader' &&
    ['pending', 'vetoed'].includes(decision.status) &&
    !decision.leader_approvals?.includes(user.id);

  const canVeto =
    profile.role === 'admin' && decision.status === 'approved';

  return `
    <div class="gov-item">
      <p><b>${esc(decision.title)}</b>
        <span class="role-tag">${esc(decision.status)}</span>
      </p>
      <p class="tiny">${esc(decision.details)}</p>
      <p class="tiny">
        Votes this round: ${approvals}/3 ·
        ${esc(decision.decision_type.replace('_', ' '))}
      </p>
      ${decision.veto_reason
        ? `<p class="tiny">Veto reason: ${esc(decision.veto_reason)}</p>`
        : ''}
      ${canVote
        ? `<button class="quiet vote-decision" data-id="${esc(decision.id)}" type="button">Cast my vote</button>`
        : ''}
      ${canVeto
        ? `<button class="quiet veto-decision" data-id="${esc(decision.id)}" type="button">Veto decision</button>`
        : ''}
    </div>
  `;
}

async function submitProposal(event) {
  event.preventDefault();

  const type = document.querySelector('#decisionType').value;

  const payload = {
    title: document.querySelector('#decisionTitle').value.trim(),
    details: document.querySelector('#decisionDetails').value.trim(),
    decision_type: type,
    proposed_by: user.id
  };

  if (type === 'member_ban') {
    payload.target_user_id = document.querySelector('#targetUser').value;
    payload.ban_reason = document.querySelector('#banReason').value.trim();

    if (!payload.target_user_id || payload.ban_reason.length < 3) {
      alert('Choose a member and enter a ban reason of at least 3 characters.');
      return;
    }
  }

  const button = event.submitter;
  button.disabled = true;

  const { error } = await supabase
    .from('government_decisions')
    .insert(payload);

  if (error) {
    alert(safeError(error));
    button.disabled = false;
  } else {
    await openGovernmentDesk();
  }
}

/* ---------------- STARTUP ---------------- */

async function init() {
  if (!configured) {
    app.innerHTML = `
      <main class="setup">
        <div class="seal">✦</div>
        <p class="eyebrow">PROJECT STARTER</p>
        <h1>THE REPUBLIC<br>OF THE PEOPLE</h1>
        <p class="muted">Your website is ready for its Supabase connection.</p>
        <div class="setup-card">
          <h2>Supabase connection needed</h2>
          <p>Open <code>public/config.js</code> and enter your project URL and publishable key. Never use a service-role or secret key in browser code.</p>
        </div>
      </main>`;
    return;
  }

  try {
    const savedSlot = localStorage.getItem(ACTIVE_SESSION_SLOT_KEY);
    activeSessionSlot = savedSlot === 'admin' ? 'admin' : 'member';
  } catch {
    activeSessionSlot = 'member';
  }

  // Each account gets its own persistent Supabase Auth storage key.
  // This prevents one account's sign-in from replacing the other account's session.
  adminSupabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      storageKey: 'rotp-admin-auth',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: activeSessionSlot === 'admin'
    }
  });

  memberSupabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      storageKey: 'rotp-member-auth',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: activeSessionSlot === 'member'
    }
  });

  supabase = clientForSlot(activeSessionSlot);
  bindAuthEvents(adminSupabase);
  bindAuthEvents(memberSupabase);

  try {
    const {
      data: { session },
      error
    } = await supabase.auth.getSession();

    if (error) throw error;

    // Start one site-wide checker. It runs on the login screen,
    // the chat screen, and the lockdown screen.
    startLockPolling();

    if (window.location.hash.includes('type=recovery')) {
      showPasswordResetView();
    } else {
      // loadApp checks lockdown before displaying either login or chat.
      await loadApp();
    }
  } catch (error) {
    app.innerHTML = `
      <main class="setup">
        <h2>Could not connect</h2>
        <p>${esc(safeError(error))}</p>
        <p>Check the Supabase URL, publishable key, and database setup.</p>
      </main>`;
  }
}

init();
