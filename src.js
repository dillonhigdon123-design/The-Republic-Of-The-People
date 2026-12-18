
import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './public/config.js';
import { BLOCKED_WORDS } from './public/words.js';
import './public/style.css';

const app = document.querySelector('#app');
const configured = /^https:\/\//.test(SUPABASE_URL) && !SUPABASE_URL.includes('YOUR_') && SUPABASE_ANON_KEY.length > 30 && !SUPABASE_ANON_KEY.includes('YOUR_');
let supabase, user = null, profile = null, activeRoom = 'general', msgSub = null;
let messages = [], rooms = [], banned = false;

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
const roleName = role => ({ leader: 'Leader', admin: 'Administrator', member: 'Citizen' }[role] || 'Citizen');
const safeError = error => error?.message || 'Something went wrong. Please try again.';
const notice = message => { const el = document.querySelector('#notice'); if (el) el.textContent = message; };

// Detect common US physical address formats.
const ADDRESS_PATTERNS = [
  /\bP\.?\s*O\.?\s*Box\s*#?\s*\d+[A-Z0-9-]*\b/gi,
  /\bRural\s+Route\s+#?\s*\d+\s+Box\s+#?\s*\d+[A-Z0-9-]*\b/gi,
  /\bRR\s+#?\s*\d+\s+Box\s+#?\s*\d+[A-Z0-9-]*\b/gi,
  /\b\d{1,6}[A-Z]?(?:-\d{1,6})?\s+(?:(?:N|S|E|W|NE|NW|SE|SW)\.?\s+)?(?:[A-Z0-9.'’-]+\s+){0,5}(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Drive|Dr\.?|Lane|Ln\.?|Court|Ct\.?|Circle|Cir\.?|Way|Place|Pl\.?|Terrace|Ter\.?|Parkway|Pkwy\.?|Highway|Hwy\.?|Trail|Trl\.?|Loop)\b(?:\s*,?\s*(?:Apt\.?|Apartment|Unit|Suite|Ste\.?|#)\s*[A-Z0-9-]+)?/gi,
  /\b\d{1,6}[A-Z]?(?:-\d{1,6})?\s+(?:(?:N|S|E|W|NE|NW|SE|SW)\.?\s+)?(?:[A-Z0-9.'’-]+\s+){1,5}(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Drive|Dr\.?|Lane|Ln\.?|Court|Ct\.?|Circle|Cir\.?|Way|Place|Pl\.?|Terrace|Ter\.?|Parkway|Pkwy\.?|Highway|Hwy\.?|Trail|Trl\.?|Loop)\b(?:\s*,\s*[A-Z][A-Z .'-]+,?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?)?/gi
];

function findAddressMatches(value) {
  const source = String(value ?? '');
  const matches = [];

  for (const pattern of ADDRESS_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      if (match[0]) matches.push({
        start: match.index,
        end: match.index + match[0].length
      });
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

// Enforce basic community rules before messages are sent.
function moderateMessage(value) {
  const body = String(value ?? '').trim();

  if (!body) return 'Messages cannot be empty.';
  if (body.length > 1500) return 'Messages cannot exceed 1,500 characters.';
  if (containsAddress(body)) return 'Physical addresses are not allowed. Remove the address and try again.';

  const privateInfoPatterns = [
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
    /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/,
    /\b(?:\d[ -]*?){13,19}\b/
  ];

  if (privateInfoPatterns.some(pattern => pattern.test(body))) {
    return 'Possible private information detected. Email addresses, phone numbers, and payment-card numbers are not allowed.';
  }

  const harassmentPatterns = [
    /\b(?:i will|i'm going to|im going to)\s+(?:hurt|attack|beat up|threaten)\s+(?:you|them|him|her)\b/i,
    /\b(?:i will|i'm going to|im going to)\s+(?:find|come after)\s+(?:you|them|him|her)\b/i,
    /\b(?:nobody likes you|everyone hates you|you are worthless|you are pathetic)\b/i,
    /\b(?:shut up|idiot|moron)\b/i
  ];

  if (harassmentPatterns.some(pattern => pattern.test(body))) {
    return 'This message may violate the respect and no-harassment rules. Please rewrite it respectfully.';
  }

  if (/(https?:\/\/|www\.)/i.test(body)) {
    return 'Links are blocked to help keep spam out of the square.';
  }

  if (/(.)\1{9,}/i.test(body)) {
    return 'Repeated-character spam is not allowed.';
  }

  const words = body.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length >= 12) {
    const counts = new Map();
    for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    if ([...counts.values()].some(count => count >= 7)) {
      return 'Repetitive spam is not allowed.';
    }
  }

  return null;
}

function filterText(value) {
  let result = String(value ?? '');

  const addresses = findAddressMatches(result);
  for (const match of addresses.reverse()) {
    result = result.slice(0, match.start) +
      '[ADDRESS HIDDEN]' +
      result.slice(match.end);
  }

  for (const word of BLOCKED_WORDS) {
    if (!word) continue;
    const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(
      new RegExp(`\\b${escapedWord}\\b`, 'gi'),
      match => '•'.repeat(Math.min(match.length, 8))
    );
  }

  return result;
}

async function clearRoomSubscription() {
  if (msgSub) {
    await supabase.removeChannel(msgSub);
    msgSub = null;
  }
}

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
        <form id="authForm">
          <label>Email<input type="email" id="email" required autocomplete="email"></label>
          <label id="usernameLabel" hidden>Username<input id="username" maxlength="24" minlength="3" autocomplete="username" placeholder="Shown to other members"></label>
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
    document.querySelector('#password').autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
    document.querySelector('#authSubmit').textContent = mode === 'login' ? 'Sign in' : 'Create account';
    document.querySelector('#forgotPassword').hidden = mode !== 'login';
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
      notice('If an account exists for that email, a password reset email has been sent. Check your inbox and spam folder.');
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
    notice('Please wait…');

    const email = document.querySelector('#email').value.trim();
    const password = document.querySelector('#password').value;

    try {
      if (mode === 'signup') {
        const username = document.querySelector('#username').value.trim();
        if (username.length < 3) throw new Error('Username must be at least 3 characters.');

        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: { data: { username } }
        });

        if (error) throw error;
        if (data.session) await loadApp();
        else notice('Account created. Check your email to confirm, then sign in.');
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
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
            <input type="password" id="newPassword" minlength="8" autocomplete="new-password" required>
          </label>
          <button class="primary full" type="submit" id="resetSubmit">Update password</button>
        </form>
        <p id="notice" class="notice"></p>
      </section>
    </main>`;

  document.querySelector('#resetPasswordForm').onsubmit = async event => {
    event.preventDefault();
    const button = document.querySelector('#resetSubmit');
    const password = document.querySelector('#newPassword').value;
    button.disabled = true;
    notice('Updating password...');

    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      notice('Password updated. Loading your account...');
      await loadApp();
    } catch (error) {
      notice(safeError(error));
      button.disabled = false;
    }
  };
}

async function loadApp() {
  const { data: { user: currentUser }, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;

  user = currentUser;
  if (!user) {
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
  const { data, error } = await supabase.from('rooms')
    .select('slug,name,created_at')
    .order('created_at');

  if (error) throw error;
  rooms = data || [];

  if (!rooms.some(room => room.slug === activeRoom)) {
    activeRoom = rooms[0]?.slug || 'general';
  }
}

async function renderShell() {
  const governmentRole = profile.role === 'leader' || profile.role === 'admin';

  app.innerHTML = `
    <div class="layout">
      <aside class="sidebar">
        <div class="brand-small">
          <div class="mini-seal">✦</div>
          <div><b>THE REPUBLIC</b><small>OF THE PEOPLE</small></div>
        </div>
        <div class="section-label">COMMUNITY</div>
        <nav id="roomList">
          ${rooms.map(room => `<button class="room ${room.slug === activeRoom ? 'selected' : ''}" data-room="${esc(room.slug)}" type="button"><span>#</span>${esc(room.name)}</button>`).join('')}
        </nav>
        <div class="side-bottom">
          <div class="section-label">YOUR ACCOUNT</div>
          <div class="user-mini">
            <div class="avatar">${esc((profile.username || 'C')[0].toUpperCase())}</div>
            <div class="user-meta"><b>${esc(profile.username)}</b><small>${roleName(profile.role)}</small></div>
          </div>
          <button class="quiet full" id="signout" type="button">Sign out</button>
        </div>
      </aside>

      <main class="chat">
        <header class="topbar">
          <div><div class="crumb">REPUBLIC / COMMUNITY</div><h2 id="roomTitle"># ${esc(rooms.find(room => room.slug === activeRoom)?.name || activeRoom)}</h2></div>
          <div class="top-actions">
            <span class="online-pill"><i></i> Live chat</span>
            <button class="quiet" id="safetyBtn" type="button">Safety</button>
          </div>
        </header>

        <div class="welcome">
          <div><span class="eyebrow">PUBLIC SQUARE</span><h3>Welcome to the conversation.</h3><p>Keep it thoughtful. Treat every citizen with respect.</p></div>
        </div>

        <section class="messages" id="messages" aria-live="polite"></section>

        <div class="composer-wrap">
          <div id="notice" class="notice"></div>
          ${banned ? '<p class="notice">Your account is currently banned from sending messages.</p>' : ''}
          <form id="sendForm" class="composer">
            <textarea id="messageInput" maxlength="1500" rows="1" placeholder="${banned ? 'Messaging is disabled for this account' : `Message #${esc(activeRoom)}`}" ${banned ? 'disabled' : ''} required></textarea>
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
          <div class="crest">✦</div><h3>One community.</h3>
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
          <p>Profanity and recognizable street addresses are filtered. Never post private information. Report messages that break the rules.</p>
          <button class="quiet full" id="reportInfo" type="button">How reporting works</button>
        </div>
        <div class="right-card" id="govCard">
          <h4>GOVERNMENT</h4>
          <p>Role: <b>${roleName(profile.role)}</b></p>
          <p class="tiny muted">Decisions require all three Leaders. The Administrator may veto an approved decision; the Leaders can override with a fresh unanimous vote.</p>
          ${governmentRole ? '<button class="quiet full" id="openGov" type="button">Open government desk</button>' : ''}
        </div>
      </aside>
    </div>`;

  document.querySelectorAll('[data-room]').forEach(button => button.onclick = async () => {
    if (button.dataset.room === activeRoom) return;

    activeRoom = button.dataset.room;
    document.querySelectorAll('[data-room]').forEach(item => item.classList.toggle('selected', item === button));
    document.querySelector('#roomTitle').textContent = '# ' + (rooms.find(room => room.slug === activeRoom)?.name || activeRoom);
    document.querySelector('#messageInput').placeholder = banned ? 'Messaging is disabled for this account' : 'Message #' + activeRoom;

    await clearRoomSubscription();
    await loadMessages();
    subscribeToRoom();
  });

  document.querySelector('#signout').onclick = async () => {
    await clearRoomSubscription();
    const { error } = await supabase.auth.signOut();
    if (error) notice(safeError(error));
    user = null;
    profile = null;
    authView();
  };

  document.querySelector('#safetyBtn').onclick = () => alert('Profanity and recognizable street addresses are filtered. Do not post home addresses or other private information. Use the report button to alert the Leaders.');
  document.querySelector('#reportInfo').onclick = () => alert('Use the ⚑ Report button under a message and explain the rule violation. Reports are visible to the Leaders.');
  document.querySelector('#openGov')?.addEventListener('click', openGovernmentDesk);

  const input = document.querySelector('#messageInput');

  input.oninput = () => {
    document.querySelector('#charCount').textContent = `${input.value.length} / 1500`;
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

async function loadMessages() {
  const { data, error } = await supabase.from('messages')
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
    const time = new Date(message.created_at).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit'
    });

    const safeBody = esc(filterText(message.body)).replace(/\n/g, '<br>');

    return `<article class="message" data-id="${esc(message.id)}">
      <div class="avatar">${esc((message.profiles?.username || '?')[0].toUpperCase())}</div>
      <div class="msg-content">
        <div class="msg-head">
          <b>${esc(message.profiles?.username || 'Citizen')}</b>
          <span class="role-tag ${message.profiles?.role === 'leader' ? 'leader' : ''}">${roleName(message.profiles?.role)}</span>
          <time>${esc(time)}</time>
        </div>
        <p class="msg-body">${safeBody}</p>
        <div class="msg-actions">
          ${own || profile.role === 'admin' ? `<button class="text-btn delete-message" data-id="${esc(message.id)}" type="button">Delete</button>` : ''}
          ${own ? '' : `<button class="text-btn report" data-id="${esc(message.id)}" type="button">⚑ Report</button>`}
        </div>
      </div>
    </article>`;
  }).join('') || '<div class="empty"><div>✦</div><b>The square is quiet.</b><p>Start the conversation.</p></div>';

  box.querySelectorAll('.report').forEach(button => button.onclick = async () => {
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
      alert(error.code === '23505' ? 'You have already reported this message.' : safeError(error));
    } else {
      alert('Report sent to the Leaders. Thank you.');
    }
  });

  // Members can delete their own messages. Administrators can delete any message.
  box.querySelectorAll('.delete-message').forEach(button => button.onclick = async () => {
    const message = messages.find(item => item.id === button.dataset.id);
    if (!message) return;

    const canDelete = message.user_id === user.id || profile.role === 'admin';
    if (!canDelete) {
      alert('You do not have permission to delete this message.');
      return;
    }

    if (!confirm('Delete this message? This cannot be undone.')) return;

    button.disabled = true;
    const { error } = await supabase.from('messages')
      .delete()
      .eq('id', button.dataset.id);

    if (error) {
      alert(safeError(error));
      button.disabled = false;
      return;
    }

    messages = messages.filter(item => item.id !== button.dataset.id);
    renderMessages();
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
      const { data, error } = await supabase.from('messages')
        .select('id,body,created_at,user_id,profiles(username,role)')
        .eq('id', payload.new.id)
        .single();

      if (!error && data && !messages.some(message => message.id === data.id)) {
        messages.push(data);
        messages.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        if (messages.length > 100) messages = messages.slice(-100);
        renderMessages();
      }
    }).subscribe();
}

async function openGovernmentDesk() {
  const card = document.querySelector('#govCard');
  if (!card) return;

  card.innerHTML = '<h4>GOVERNMENT DESK</h4><p>Loading…</p>';

  try {
    const [
      { data: decisions, error: decisionsError },
      { data: reports, error: reportsError },
      { data: members, error: membersError }
    ] = await Promise.all([
      supabase.from('government_decisions').select('*').order('created_at', { ascending: false }).limit(30),
      profile.role === 'leader'
        ? supabase.from('reports').select('id,reason,status,created_at,messages(body,profiles(username))').eq('status', 'open').order('created_at', { ascending: false }).limit(20)
        : Promise.resolve({ data: [], error: null }),
      profile.role === 'leader'
        ? supabase.from('profiles').select('id,username').order('username')
        : Promise.resolve({ data: [], error: null })
    ]);

    if (decisionsError) throw decisionsError;
    if (reportsError) throw reportsError;
    if (membersError) throw membersError;

    card.innerHTML = `<h4>GOVERNMENT DESK</h4>
      <p class="tiny muted">All three Leaders must vote. The Administrator may veto an approved decision. A veto requires a new unanimous vote to override.</p>
      ${profile.role === 'leader' ? `<form id="proposalForm" class="gov-form">
        <label>Decision title<input id="decisionTitle" maxlength="120" required></label>
        <label>Type<select id="decisionType">
          <option value="law">Community rule</option>
          <option value="admin_change">Administrator change</option>
          <option value="other">Other</option>
          <option value="member_ban">Member ban</option>
        </select></label>
        <label>Details<textarea id="decisionDetails" maxlength="2000" required></textarea></label>
        <div id="banFields" hidden>
          <label>Member to ban<select id="targetUser">${(members || []).filter(member => member.id !== user.id).map(member => `<option value="${esc(member.id)}">${esc(member.username)}</option>`).join('')}</select></label>
          <label>Ban reason<input id="banReason" maxlength="500"></label>
        </div>
        <button class="primary full" type="submit">Propose decision</button>
      </form>` : ''}
      <h4>DECISIONS</h4>
      <div id="decisionList">${(decisions || []).map(decision => renderDecision(decision)).join('') || '<p class="tiny muted">No decisions yet.</p>'}</div>
      ${profile.role === 'leader' ? `<h4>OPEN REPORTS</h4>
        <div>${(reports || []).map(report => `<div class="gov-item">
          <p><b>${esc(report.messages?.profiles?.username || 'Member')}</b>: ${esc(report.reason)}</p>
          <p class="tiny">${esc(filterText(report.messages?.body || 'Message unavailable'))}</p>
          <button class="text-btn report-status" data-id="${esc(report.id)}" data-status="reviewed">Mark reviewed</button>
          <button class="text-btn report-status" data-id="${esc(report.id)}" data-status="dismissed">Dismiss</button>
        </div>`).join('') || '<p class="tiny muted">No open reports.</p>'}</div>` : ''}
      <button class="quiet full" id="closeGov" type="button">Close government desk</button>`;

    document.querySelector('#closeGov').onclick = () => renderShell();

    const typeSelect = document.querySelector('#decisionType');
    typeSelect?.addEventListener('change', () => {
      document.querySelector('#banFields').hidden = typeSelect.value !== 'member_ban';
    });

    document.querySelector('#proposalForm')?.addEventListener('submit', submitProposal);

    document.querySelectorAll('.vote-decision').forEach(button => button.onclick = async () => {
      button.disabled = true;
      try {
        const { error } = await supabase.rpc('leader_vote', { p_decision: button.dataset.id });
        if (error) throw error;
        await openGovernmentDesk();
      } catch (error) {
        alert(safeError(error));
        button.disabled = false;
      }
    });

    document.querySelectorAll('.veto-decision').forEach(button => button.onclick = async () => {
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
    });

    document.querySelectorAll('.report-status').forEach(button => button.onclick = async () => {
      button.disabled = true;
      const { error } = await supabase.from('reports')
        .update({ status: button.dataset.status })
        .eq('id', button.dataset.id);

      if (error) {
        alert(safeError(error));
        button.disabled = false;
      } else {
        await openGovernmentDesk();
      }
    });
  } catch (error) {
    card.innerHTML = `<h4>GOVERNMENT DESK</h4><p class="notice">${esc(safeError(error))}</p><button class="quiet full" id="closeGov" type="button">Close</button>`;
    document.querySelector('#closeGov').onclick = () => renderShell();
  }
}

function renderDecision(decision) {
  const approvals = Array.isArray(decision.leader_approvals) ? decision.leader_approvals.length : 0;
  const canVote = profile.role === 'leader' &&
    ['pending', 'vetoed'].includes(decision.status) &&
    !decision.leader_approvals?.includes(user.id);
  const canVeto = profile.role === 'admin' && decision.status === 'approved';

  return `<div class="gov-item">
    <p><b>${esc(decision.title)}</b> <span class="role-tag">${esc(decision.status)}</span></p>
    <p class="tiny">${esc(decision.details)}</p>
    <p class="tiny">Votes this round: ${approvals}/3 · ${esc(decision.decision_type.replace('_',' '))}</p>
    ${decision.veto_reason ? `<p class="tiny">Veto reason: ${esc(decision.veto_reason)}</p>` : ''}
    ${canVote ? `<button class="quiet vote-decision" data-id="${esc(decision.id)}" type="button">Cast my vote</button>` : ''}
    ${canVeto ? `<button class="quiet veto-decision" data-id="${esc(decision.id)}" type="button">Veto decision</button>` : ''}
  </div>`;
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

  const { error } = await supabase.from('government_decisions').insert(payload);

  if (error) {
    alert(safeError(error));
    button.disabled = false;
  } else {
    await openGovernmentDesk();
  }
}

async function init() {
  if (!configured) {
    app.innerHTML = `<main class="setup">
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

  supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  supabase.auth.onAuthStateChange(event => {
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

  try {
    const { data: { session }, error } = await supabase.auth.getSession();
    if (error) throw error;

    if (window.location.hash.includes('type=recovery')) {
      showPasswordResetView();
    } else if (session) {
      await loadApp();
    } else {
      authView();
    }
  } catch (error) {
    app.innerHTML = `<main class="setup">
      <h2>Could not connect</h2>
      <p>${esc(safeError(error))}</p>
      <p>Check the Supabase URL, publishable key, and database setup.</p>
    </main>`;
  }
}

init();
