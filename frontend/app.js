/* ReviewGuard dashboard — real client for the Worker API (/api/*).
 * Same-origin by default; override with window.RG_CONFIG.API_BASE.
 * Every action below hits a real server endpoint. Nothing is faked. */
'use strict';

const API = (window.RG_CONFIG && window.RG_CONFIG.API_BASE) || '';

/* ---------------- helpers ---------------- */
function esc(t){ const d=document.createElement('div'); d.textContent=t??''; return d.innerHTML; }
function stars(n){ n=Math.max(0,Math.min(5,Math.round(n||0))); return '★'.repeat(n)+'☆'.repeat(5-n); }
function firstName(n){ return String(n||'there').trim().split(/\s+/)[0]; }
function relTime(iso){
  if(!iso) return '—';
  const ms = Date.now()-new Date(iso).getTime(); if(ms<0) return 'just now';
  const m = Math.floor(ms/60000);
  if(m<1) return 'just now'; if(m<60) return m+'m ago';
  const h = Math.floor(m/60); if(h<24) return h+'h ago';
  const d = Math.floor(h/24); if(d<30) return d+'d ago';
  return new Date(iso).toLocaleDateString();
}
function fmtHrs(h){
  if(h==null) return '—';
  const m = Math.round(h*60);
  if(m<60) return m+'m';
  const hh = Math.floor(m/60); if(hh<48) return hh+'h '+(m%60)+'m';
  return Math.floor(hh/24)+'d '+Math.floor(hh%24)+'h';
}
function toast(msg){ const t=document.getElementById('toast'); t.textContent=msg; t.hidden=false; clearTimeout(t._h); t._h=setTimeout(()=>t.hidden=true,4200); }
function avatarBg(name){ let h=0; for(const c of String(name)) h=(h*31+c.charCodeAt(0))%360; return `linear-gradient(135deg,hsl(${h},60%,52%),hsl(${(h+45)%360},60%,40%))`; }

class ApiError extends Error { constructor(status, message){ super(message); this.status=status; } }

async function api(path, { method='GET', body=null } = {}){
  const res = await fetch(API + path, {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  let data = {};
  if (ct.includes('json')) { try { data = await res.json(); } catch { data = {}; } }
  if (!res.ok) throw new ApiError(res.status, data.error || `Request failed (HTTP ${res.status})`);
  return data;
}

async function withBtn(btn, label, fn){
  const orig = btn.innerHTML; btn.disabled = true; btn.innerHTML = '⏳ ' + label;
  try { await fn(); }
  catch(e){ toast('Error: ' + e.message); }
  finally { btn.disabled = false; btn.innerHTML = orig; }
}

/* ---------------- state ---------------- */
let ME = null, HEALTH = null, LOCATIONS = [], REVIEWS = [];

/* ---------------- navigation ---------------- */
document.querySelectorAll('.js-open-app').forEach(b=>b.onclick=initApp);
document.querySelectorAll('.js-open-landing').forEach(b=>b.onclick=()=>{
  document.getElementById('view-app').hidden=true;
  document.getElementById('view-landing').hidden=false;
  window.scrollTo(0,0);
});
document.getElementById('seeHow').onclick=()=>document.getElementById('howSection').scrollIntoView({behavior:'smooth'});
document.querySelectorAll('.side-link').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('.side-link').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.view').forEach(x=>x.classList.remove('active'));
  b.classList.add('active');
  const v = b.dataset.view;
  document.getElementById('view-'+v).classList.add('active');
  if(v==='stats') renderStats();
  if(v==='settings') renderSettings();
});
document.addEventListener('keydown',e=>{ if(e.key==='Escape') document.getElementById('reviewModal').hidden=true; });

function showOnly(id){
  document.querySelectorAll('main .view').forEach(x=>x.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  document.querySelectorAll('.side-link').forEach(x=>x.classList.toggle('active', x.dataset.view===id.replace('view-','')));
}

/* ---------------- boot ---------------- */
async function initApp(){
  document.getElementById('view-landing').hidden=true;
  document.getElementById('view-app').hidden=false;
  window.scrollTo(0,0);
  oauthNotice();
  try { HEALTH = await api('/api/health'); }
  catch(e){ HEALTH = null; }
  try {
    const d = await api('/api/auth/me');
    ME = d.user;
    await loadAll();
    showOnly('view-reviews');
    renderSidebar();
  } catch(e){
    ME = null;
    showOnly('view-connect');
    renderConnectPanel();
  }
}

/* Honest OAuth return messages (?oauth=… set by the worker callback). */
function oauthNotice(){
  const q = new URLSearchParams(location.search);
  const code = q.get('oauth') || (q.get('connected') ? 'connected' : null);
  if(!code) return;
  history.replaceState(null, '', location.pathname);
  const msgs = {
    connected: 'Connected ✓ — re-sync your locations in Settings.',
    denied: 'You denied Google access. ReviewGuard can\'t sync reviews without it — click Connect to try again.',
    error: 'Google sign-in failed on the server. Check the Worker logs and try again.',
    csrf: 'Security check failed (stale session). Please click Connect again.',
    norefresh: 'Google didn\'t return a refresh token. Click Connect again and re-consent so ReviewGuard can poll reviews.',
  };
  toast(msgs[code] || ('Sign-in notice: ' + code));
}

function renderConnectPanel(){
  const warn = document.getElementById('oauthWarn');
  if (HEALTH && !HEALTH.googleOAuth){
    warn.hidden = false;
    warn.textContent = 'Heads-up: the server is missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (see docs/SETUP.md). Connecting will show a server error page until the owner adds them.';
  } else warn.hidden = true;
}
document.getElementById('connectGoogleBtn').onclick=()=>{
  window.location.href = API + '/api/auth/google';
};

function renderSidebar(){
  document.getElementById('sideBizName').textContent = ME ? (ME.name || ME.email) : 'ReviewGuard';
  const plan = ME ? ME.plan : null;
  const lim = ME && ME.drafts_limit >= 0 ? `${ME.drafts_used}/${ME.drafts_limit} drafts used` : 'unlimited drafts';
  document.getElementById('sideBizMeta').textContent = plan ? `Plan: ${plan} · ${lim}` : 'Sign in to get started';
  const pill = document.getElementById('connPill');
  const on = !!(LOCATIONS.length);
  pill.classList.toggle('on', on);
  pill.innerHTML = on ? '<i></i>GBP connected' : '<i></i>Not connected';
}

async function loadAll(){
  const [locs, stats] = await Promise.all([
    api('/api/locations'),
    api('/api/stats'),
  ]);
  LOCATIONS = locs.locations || [];
  const lf = document.getElementById('locFilter');
  lf.innerHTML = '<option value="">All locations</option>' +
    LOCATIONS.map(l=>`<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
  await loadReviews();
  renderHeaderStats(stats.stats);
}

async function loadReviews(){
  const d = await api('/api/reviews');
  REVIEWS = d.reviews || [];
  renderReviews();
}

/* ---------------- reviews view ---------------- */
function renderHeaderStats(s){
  document.getElementById('stTotal').textContent = s.total;
  document.getElementById('stPending').textContent = s.pending;
  document.getElementById('stRate').textContent = s.responseRate + '%';
  document.getElementById('stAvg').textContent = fmtHrs(s.avgResponseHrs);
  const pend = s.pending;
  document.getElementById('reviewsSub').textContent =
    (LOCATIONS.length ? `${LOCATIONS.length} location(s) synced · ` : 'No locations synced · ') +
    (pend ? `${pend} review(s) waiting for a reply — faster replies win more customers.` : 'All caught up. Every review has a reply. 🎉');
}

function filteredReviews(){
  const q = (document.getElementById('searchReviews').value||'').toLowerCase();
  const fs = document.getElementById('filterStatus').value;
  const fst = document.getElementById('filterStars').value;
  const lid = document.getElementById('locFilter').value;
  return REVIEWS.filter(r=>
    (!q || (r.text||'').toLowerCase().includes(q) || (r.author_name||'').toLowerCase().includes(q)) &&
    (!fs || (fs==='pending' ? !r.has_owner_reply : r.has_owner_reply)) &&
    (!fst || String(r.rating)===fst) &&
    (!lid || r.location_id===lid)
  ).sort((a,b)=>new Date(b.published_at||b.created_at)-new Date(a.published_at||a.created_at));
}

function sentimentOf(r){
  if(r.rating>=4) return ['positive','sent-pos'];
  if(r.rating<=2) return ['negative','sent-neg'];
  return ['mixed','sent-mix'];
}

function renderReviews(){
  const list = document.getElementById('reviewList'); list.innerHTML='';
  const items = filteredReviews();
  document.getElementById('emptyReviews').hidden = REVIEWS.length>0;
  list.style.display = items.length ? '' : 'none';
  items.forEach(r=>list.appendChild(reviewCard(r)));
}

function reviewCard(r){
  const d = document.createElement('div'); d.className='review-card';
  const manual = !r.gbp_name;
  const [sent, sentCls] = sentimentOf(r);
  let body = `
    <div class="review-top">
      <div class="reviewer">
        <div class="avatar" style="background:${avatarBg(r.author_name)}">${esc(firstName(r.author_name)[0].toUpperCase())}</div>
        <div><strong>${esc(r.author_name||'Customer')}</strong><span class="review-date">${relTime(r.published_at)} · ${esc(r.locations?.name || 'Google')}</span></div>
      </div>
      <div class="badges">
        ${manual?'<span class="badge sample">manual</span>':''}
        <span class="sent-tag ${sentCls}">${sent}</span>
        <span class="stars">${stars(r.rating)}</span>
        <span class="badge ${r.has_owner_reply?'replied':'pending'}">${r.has_owner_reply?'Replied':'Pending'}</span>
      </div>
    </div>
    <p class="review-text">“${esc(r.text||'(rating only)')}”</p>`;

  if(r.has_owner_reply){
    body += `<div class="reply-box">${esc(r.owner_reply_text||'')}<div class="reply-meta">Owner reply ${r.owner_reply_at?('· '+relTime(r.owner_reply_at)):''} ${manual?'· stored here (manual review)':'· live on Google'}</div></div>`;
  } else if(r.draft && r.draft.status==='pending'){
    body += `<div class="draft-box">
      <div class="draft-head"><span>✨ AI draft — review, edit, approve</span></div>
      <textarea data-draft>${esc(r.draft.draft_text)}</textarea>
      <div class="draft-actions">
        <button class="btn btn-primary btn-sm" data-act="approve">✓ Approve &amp; post</button>
        <button class="btn btn-sm" data-act="regen">↻ Regenerate</button>
        <button class="btn btn-sm" data-act="discard">Reject</button>
      </div></div>`;
  } else if(r.draft && r.draft.status==='failed'){
    body += `<div class="card-actions"><button class="btn btn-primary btn-sm" data-act="regen">↻ Retry draft</button></div>`;
  } else {
    body += `<div class="card-actions">
      <button class="btn btn-primary btn-sm" data-act="generate">✨ Generate AI draft</button>
    </div>`;
  }
  if(manual){
    body += `<div class="card-actions" style="margin-top:.5rem"><button class="btn btn-sm btn-danger-ghost" data-act="delete">Delete review</button></div>`;
  }
  d.innerHTML = body;
  d.querySelectorAll('[data-act]').forEach(b=>b.onclick=()=>cardAction(r, b.dataset.act, b, d));
  return d;
}

async function cardAction(r, act, btn, cardEl){
  if(act==='generate'){
    await withBtn(btn, 'Drafting…', async()=>{
      const d = await api('/api/drafts/generate', { method:'POST', body:{ review_id: r.id } });
      await loadReviews();
      toast(d.reused ? 'Existing pending draft loaded' : 'Draft ready ✨ — review and approve');
    });
  }
  else if(act==='regen'){
    await withBtn(btn, 'Drafting…', async()=>{
      if(r.draft && r.draft.status==='pending'){
        await api(`/api/drafts/${r.draft.id}/reject`, { method:'POST' });
      }
      await api('/api/drafts/generate', { method:'POST', body:{ review_id: r.id } });
      await loadReviews(); toast('New draft ready ✨');
    });
  }
  else if(act==='discard'){
    if(!confirm('Reject this draft?')) return;
    await withBtn(btn, 'Rejecting…', async()=>{
      await api(`/api/drafts/${r.draft.id}/reject`, { method:'POST' });
      await loadReviews(); toast('Draft rejected');
    });
  }
  else if(act==='approve'){
    const ta = cardEl.querySelector('[data-draft]');
    const finalText = (ta ? ta.value : r.draft.draft_text).trim();
    if(finalText.length < 2){ toast('Reply text is too short'); return; }
    await withBtn(btn, 'Posting…', async()=>{
      const d = await api(`/api/drafts/${r.draft.id}/approve`, { method:'POST', body:{ final_text: finalText } });
      await loadReviews();
      toast(d.posted_to_google === false
        ? 'Reply saved ✓ (manual review — stored here, not posted to Google)'
        : 'Reply posted to Google ✓');
    });
  }
  else if(act==='delete'){
    if(!confirm(`Delete this manually-added review by "${r.author_name||'Customer'}"?`)) return;
    await withBtn(btn, 'Deleting…', async()=>{
      await api(`/api/reviews/${r.id}`, { method:'DELETE' });
      await loadReviews(); toast('Review deleted');
    });
  }
}

['searchReviews','filterStatus','filterStars'].forEach(id=>
  document.getElementById(id).addEventListener('input',renderReviews));
document.getElementById('locFilter').addEventListener('change',renderReviews);
document.getElementById('emptySyncBtn').onclick=()=>document.getElementById('syncLocBtn').click();
document.getElementById('emptyAddBtn').onclick=openReviewModal;
document.getElementById('addReviewBtn').onclick=openReviewModal;

/* ---------------- stats view ---------------- */
function renderStats(){
  const s = {
    total: +document.getElementById('stTotal').textContent || 0,
  };
  api('/api/stats').then(d=>{
    const st = d.stats;
    document.getElementById('sRate').textContent = st.responseRate+'%';
    document.getElementById('sAvg').textContent = fmtHrs(st.avgResponseHrs);
    document.getElementById('sPending').textContent = st.pending;
    document.getElementById('sTotal').textContent = st.total;
    const sb = document.getElementById('starBars'); sb.innerHTML='';
    const max = Math.max(1, ...[1,2,3,4,5].map(n=>st.ratingDist[n]||0));
    [5,4,3,2,1].forEach(n=>{
      const c = st.ratingDist[n]||0;
      const row = document.createElement('div'); row.className='bar-row';
      row.innerHTML=`<span class="bar-label stars">${stars(n)}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round(c/max*100)}%"></div></div><span class="bar-val">${c}</span>`;
      sb.appendChild(row);
    });
  }).catch(e=>toast('Error: '+e.message));

  const sl = document.getElementById('slowList'); sl.innerHTML='';
  const need = REVIEWS.filter(r=>!r.has_owner_reply)
    .sort((a,b)=>new Date(a.published_at||a.created_at)-new Date(b.published_at||b.created_at)).slice(0,8);
  if(!need.length) sl.innerHTML='<span class="muted">Nothing waiting — every review has a reply. 🎉</span>';
  need.forEach(r=>{
    const row=document.createElement('div'); row.className='slow-row';
    row.innerHTML=`<span>${esc(firstName(r.author_name))} · <span class="stars">${stars(r.rating)}</span> · “${esc((r.text||'').slice(0,60))}${(r.text||'').length>60?'…':''}”</span><span class="slow-time">${relTime(r.published_at)}</span>`;
    sl.appendChild(row);
  });
}

/* ---------------- settings view ---------------- */
function dot(id, ok){ const el=document.getElementById(id); el.classList.toggle('ok',!!ok); el.classList.toggle('bad',!ok); }

function renderSettings(){
  if(HEALTH){
    dot('dotGroq', HEALTH.groq);
    dot('dotOAuth', HEALTH.googleOAuth);
    dot('dotWa', HEALTH.whatsapp);
    document.getElementById('healthGroq').textContent = HEALTH.groq ? 'configured ✓' : 'missing GROQ_API_KEY — drafts will fail until added';
    document.getElementById('healthOAuth').textContent = HEALTH.googleOAuth ? 'configured ✓' : 'missing GOOGLE_CLIENT_ID — connect will fail until added';
    document.getElementById('healthWa').textContent = HEALTH.whatsapp ? 'configured ✓' : 'missing WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID — alerts disabled';
  }
  const ll = document.getElementById('locList'); ll.innerHTML='';
  document.getElementById('locListEmpty').hidden = LOCATIONS.length>0;
  LOCATIONS.forEach(l=>{
    const row=document.createElement('div'); row.className='loc-row';
    row.innerHTML=`<strong>${esc(l.name)}</strong><span class="muted small">${esc(l.address||'')}</span><span class="muted small">synced ${relTime(l.last_poll_at)}</span>`;
    ll.appendChild(row);
  });
  api('/api/tone-samples').then(d=>renderTone(d.samples||[])).catch(e=>toast('Error: '+e.message));
  document.getElementById('setWhatsapp').value = ME?.whatsapp_number || '';
  document.getElementById('waSavedNote').textContent = ME?.whatsapp_number ? `Alerts go to ${ME.whatsapp_number}.` : '';
  const lim = ME.drafts_limit >= 0 ? `${ME.drafts_limit}/month (used ${ME.drafts_used})` : 'unlimited';
  document.getElementById('planInfo').textContent =
    `${ME.name||ME.email} · plan: ${ME.plan} · AI drafts: ${lim} · signed in as ${ME.email}.`;
}

function renderTone(samples){
  const tl = document.getElementById('toneList'); tl.innerHTML='';
  if(!samples.length) tl.innerHTML='<p class="muted">No samples yet — add a few replies you\'ve written.</p>';
  samples.forEach(s=>{
    const row=document.createElement('div'); row.className='tone-row';
    row.innerHTML=`<span>“${esc(s.sample_text)}”</span><button class="btn btn-sm btn-danger-ghost" data-del="${s.id}">Delete</button>`;
    tl.appendChild(row);
  });
  tl.querySelectorAll('[data-del]').forEach(b=>b.onclick=async()=>{
    try{ await api(`/api/tone-samples/${b.dataset.del}`, { method:'DELETE' });
      const d = await api('/api/tone-samples'); renderTone(d.samples||[]);
    }catch(e){ toast('Error: '+e.message); }
  });
}

document.getElementById('toneForm').addEventListener('submit', async e=>{
  e.preventDefault();
  const v = document.getElementById('toneInput').value.trim();
  if(v.length < 10){ toast('Sample is too short (min 10 chars)'); return; }
  try{
    await api('/api/tone-samples', { method:'POST', body:{ sample_text: v } });
    document.getElementById('toneInput').value='';
    const d = await api('/api/tone-samples'); renderTone(d.samples||[]); toast('Sample saved ✓');
  }catch(err){ toast('Error: '+err.message); }
});

document.getElementById('syncLocBtn').onclick=async e=>{
  await withBtn(e.currentTarget, 'Syncing…', async()=>{
    const d = await api('/api/locations/refresh', { method:'POST' });
    LOCATIONS = d.locations || LOCATIONS;
    renderSettings(); renderSidebar(); await loadReviews();
    toast(d.added ? `Synced ✓ — ${d.added} new location(s)` : (d.message || 'Synced ✓'));
  });
};

document.getElementById('saveWaBtn').onclick=async e=>{
  const v = document.getElementById('setWhatsapp').value.trim();
  await withBtn(e.currentTarget, 'Saving…', async()=>{
    const d = await api('/api/settings', { method:'POST', body:{ whatsapp_number: v } });
    ME.whatsapp_number = d.whatsapp_number;
    document.getElementById('waSavedNote').textContent = d.whatsapp_number ? `Alerts go to ${d.whatsapp_number}.` : 'WhatsApp alerts off.';
    toast('Saved ✓');
  });
};

async function doLogout(){
  try{ await api('/api/auth/logout', { method:'POST' }); }catch{}
  ME = null; LOCATIONS = []; REVIEWS = [];
  document.getElementById('view-app').hidden=true;
  document.getElementById('view-landing').hidden=false;
  window.scrollTo(0,0);
}
document.getElementById('logoutBtn').onclick=doLogout;
document.getElementById('logoutBtn2').onclick=doLogout;

/* ---------------- add-review modal ---------------- */
const reviewModal = document.getElementById('reviewModal');
function openReviewModal(){
  if(!LOCATIONS.length){ toast('Add a location first — connect Google and sync in Settings'); return; }
  document.getElementById('rLoc').innerHTML = LOCATIONS.map(l=>`<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
  document.getElementById('rAuthor').value='';
  document.getElementById('rStars').value='5';
  document.getElementById('rDate').value=new Date().toISOString().slice(0,10);
  document.getElementById('rText').value='';
  reviewModal.hidden=false; document.getElementById('rAuthor').focus();
}
document.getElementById('reviewModalCancel').onclick=()=>reviewModal.hidden=true;
reviewModal.addEventListener('click',e=>{ if(e.target===reviewModal) reviewModal.hidden=true; });
document.getElementById('reviewForm').addEventListener('submit', async e=>{
  e.preventDefault();
  const payload = {
    location_id: document.getElementById('rLoc').value,
    author_name: document.getElementById('rAuthor').value.trim() || 'Customer',
    rating: parseInt(document.getElementById('rStars').value,10),
    text: document.getElementById('rText').value.trim(),
    published_at: document.getElementById('rDate').value || undefined,
  };
  if(payload.text.length < 2){ toast('Review text is required'); return; }
  try{
    await api('/api/reviews', { method:'POST', body: payload });
    reviewModal.hidden=true; await loadReviews(); toast('Review added ✓');
  }catch(err){ toast('Error: '+err.message); }
});
