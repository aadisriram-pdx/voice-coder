// Renders the calendar and the news for the chosen driver from data.js (dummy data, no network).
const F1 = window.F1_DATA;
// favoriteDriverId starts as null: no driver chosen yet.
const driver = F1.drivers.find((d) => d.id === F1.favoriteDriverId) ?? null;

document.getElementById('driver-name').textContent = driver ? driver.name : 'your driver (not chosen yet)';

const today = new Date(F1.today);
const nextIndex = F1.calendar.findIndex((r) => new Date(r.date) >= today);
document.getElementById('calendar-list').innerHTML = F1.calendar
  .map((r, i) => `<li class="${i === nextIndex ? 'next' : ''}"><span>R${r.round} · ${r.name}</span><span class="date">${r.date}</span></li>`)
  .join('');

document.getElementById('news-list').innerHTML = F1.news
  .filter((n) => driver && n.driverId === driver.id)
  .map((n) => `<li><a href="#">${n.title}</a><div class="meta">${n.source} · ${n.date}</div></li>`)
  .join('');
