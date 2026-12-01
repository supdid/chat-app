// 🎄 Valk Advent Calendar: 24 doors, one more unlocks each day of December (server decides).
const $ = (id) => document.getElementById(id);
const OPENED_KEY = 'valk-advent-opened';
let opened = {};
try { opened = JSON.parse(localStorage.getItem(OPENED_KEY) || '{}') || {}; } catch (err) { opened = {}; }

function reveal(door) {
  $('reveal-day').textContent = `December ${door.day}`;
  $('reveal-emoji').textContent = door.emoji;
  $('reveal-title').textContent = door.title;
  $('reveal-text').textContent = door.text;
  $('reveal').classList.remove('hidden');
  $('reveal-close').focus();
}
function closeReveal() { $('reveal').classList.add('hidden'); }
$('reveal-close').addEventListener('click', closeReveal);
$('reveal').addEventListener('click', (e) => { if (e.target === $('reveal')) closeReveal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeReveal(); });

async function load() {
  let data;
  try { data = await (await fetch('/api/advent', { cache: 'no-store' })).json(); } catch (err) {
    $('tagline').textContent = 'Couldn’t load the calendar — check your connection.';
    return;
  }
  const key = String(data.year);
  opened[key] = opened[key] || [];
  if (!data.open) $('tagline').textContent = 'The doors open on December 1st — come back then! 🎄';
  else if (data.open >= 24) $('tagline').textContent = 'All 24 doors are open — Merry Christmas! 🎄';
  else $('tagline').textContent = `Door ${data.open} is open today. ${24 - data.open} more until Christmas Eve!`;
  const byDay = new Map(data.doors.map((d) => [d.day, d]));
  const grid = $('doors');
  grid.textContent = '';
  for (let day = 1; day <= 24; day++) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'door';
    b.setAttribute('role', 'listitem');
    const door = byDay.get(day);
    const isOpened = opened[key].includes(day);
    if (!door) {
      b.classList.add('locked');
      b.textContent = String(day);
      b.setAttribute('aria-label', `Day ${day}, locked`);
      b.addEventListener('click', () => { b.animate && b.animate([{ transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'none' }], { duration: 250 }); });
    } else {
      if (day === data.open && !isOpened) b.classList.add('today');
      if (isOpened) {
        b.classList.add('opened');
        const e = document.createElement('span'); e.className = 'door-emoji'; e.textContent = door.emoji;
        const n = document.createElement('span'); n.className = 'door-num'; n.textContent = String(day);
        b.append(e, n);
      } else b.textContent = String(day);
      b.setAttribute('aria-label', `Day ${day}${isOpened ? `, opened: ${door.title}` : ', ready to open'}`);
      b.addEventListener('click', () => {
        if (!opened[key].includes(day)) {
          opened[key].push(day);
          try { localStorage.setItem(OPENED_KEY, JSON.stringify(opened)); } catch (err) { /* ignore */ }
        }
        reveal(door);
        load();
      });
    }
    grid.appendChild(b);
  }
  window.__advent = { open: data.open, doors: data.doors.length };
}
load();
