// Confirmation prompts for destructive forms
document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (form.dataset.confirm && !confirm(form.dataset.confirm)) { e.preventDefault(); return; }

  // "I want to go" and "Mark visited" update in place. Without JS the form still posts normally.
  const kind = form.dataset.ajax;
  if (!kind) return;
  e.preventDefault();
  const btn = form.querySelector('button');
  btn.disabled = true;
  try {
    const res = await fetch(form.action, { method: 'POST', headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    const place = form.closest('.place');
    const name = place.querySelector('h3').textContent;
    const say = (t) => { document.getElementById('live').textContent = t; };
    if (kind === 'want') {
      say(data.i_want ? `You want to go to ${name}` : `You no longer want to go to ${name}`);
      btn.setAttribute('aria-pressed', data.i_want);
      btn.classList.toggle('ghost', !data.i_want);
      btn.querySelector('.want-label').textContent = data.i_want ? 'You want to go' : 'I want to go';
      btn.querySelector('.want-count').textContent = data.want_count;
      const w = place.querySelector('.wanters');
      w.querySelector('.names').textContent = data.wanters;
      w.hidden = !data.wanters;
    } else {
      const visited = data.status === 'visited';
      say(visited ? `${name} marked visited` : `${name} marked not visited`);
      btn.setAttribute('aria-pressed', visited);
      btn.textContent = visited ? 'Visited' : 'Mark visited';
      place.classList.toggle('is-visited', visited);
      const tags = place.querySelector('.tags');
      tags.querySelector('.tag.done')?.remove();
      if (visited) {
        const t = document.createElement('span');
        t.className = 'tag done';
        t.textContent = 'Visited';
        tags.append(t);
      }
    }
  } catch {
    form.submit(); // fall back to a normal page post
  } finally {
    btn.disabled = false;
  }
});

// Copy buttons
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (b) {
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      const old = b.textContent;
      b.textContent = 'Copied';
      setTimeout(() => { b.textContent = old; }, 1500);
    } catch {
      b.closest('div, section')?.querySelector('.selectall')?.select();
    }
  }
});
document.querySelectorAll('.selectall').forEach((i) => i.addEventListener('focus', () => i.select()));

// Group page: filters sit open in the sidebar on wide screens, folded on phones
const filters = document.getElementById('filters');
if (filters) {
  const wide = matchMedia('(min-width: 1024px)');
  const wasOn = filters.hasAttribute('open');
  const sync = () => { filters.open = wide.matches || wasOn; };
  sync();
  wide.addEventListener('change', sync);
}

// Place form: show cuisine for restaurants and rating once visited
const type = document.getElementById('type');
const status = document.getElementById('status');
function sync() {
  if (type) document.getElementById('cuisine-wrap').hidden = type.value !== 'restaurant';
  if (status) document.getElementById('rating-wrap').hidden = status.value !== 'visited';
}
[type, status].forEach((el) => el && el.addEventListener('change', sync));
sync();
