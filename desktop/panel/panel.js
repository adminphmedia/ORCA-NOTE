const $ = (id) => document.getElementById(id);
const page = location.search.slice(1) || 'sparovani';
$(page).hidden = false;

const run = async (form, call) => {
  const error = form.querySelector('.chyba');
  const buttons = form.querySelectorAll('button');
  error.hidden = true;
  buttons.forEach((b) => { b.disabled = true; });
  const r = await call();
  buttons.forEach((b) => { b.disabled = false; });
  if (r.ok) return true;
  error.textContent = r.message;
  error.hidden = false;
  return false;
};
const step = (n) => {
  $('krok1').hidden = n !== 1;
  $('krok2').hidden = n !== 2;
  (n === 1 ? $('krok1').password : $('krok2').kod).focus();
};
$('krok1').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = $('krok1');
  const values = Object.fromEntries(new FormData(f));
  if (await run(f, () => window.orca.prihlasit(values))) { f.password.value = ''; step(2); }
});
$('krok2').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = $('krok2');
  await run(f, () => window.orca.overit(f.kod.value));
  f.kod.value = '';
});
$('zpet').addEventListener('click', () => step(1));
$('obrazovky').addEventListener('click', () => window.orca.obrazovky());
$('odpojit').addEventListener('click', () => window.orca.odpojit());
$('limit').addEventListener('change', (e) => window.orca.soubory(JSON.parse(e.target.value)));
$('pruh').querySelector('button').addEventListener('click', () => window.orca.znovu());

const size = (n) => new Intl.NumberFormat('cs', { maximumFractionDigits: 1 }).format(n / 1048576) + ' MB';
const add = (parent, tag, text) => { const el = document.createElement(tag); el.textContent = text; parent.append(el); return el; };
const TYPES = { note: 'Poznámka', notebook: 'Zápisník', notebook_stack: 'Skupina zápisníků', tag: 'Štítek', task: 'Úkol', file: 'Soubor', template: 'Šablona', project: 'Projekt', contact: 'Kontakt', asset: 'Zařízení', meeting: 'Schůzka', transcript: 'Přepis' };
const STATES = { online: 'Připojeno', offline: 'Bez připojení', syncing: 'Synchronizuji', signed_out: 'Odpojeno' };

function show(v) {
  $('oznameni').textContent = v.notice;
  $('oznameni').hidden = !v.notice;
  const f = $('krok1');
  if (!f.name.value) f.name.value = v.name;
  if (v.offered.server) { f.server.value = v.offered.server; f.code.value = v.offered.code; }

  const strip = $('pruh');
  if (page === 'pruh') {
    strip.hidden = !v.strip;
    strip.dataset.tone = v.strip?.tone ?? '';
    strip.querySelector('span').textContent = v.strip?.text ?? '';
    const b = strip.querySelector('button');
    b.hidden = !v.strip?.action;
    b.textContent = v.strip?.action ?? '';
  }
  if (page !== 'nastaveni' || !v.account) return;
  const dl = $('ucet');
  dl.replaceChildren();
  const rows = [['Server', v.account.server], ['Účet', v.account.email], ['Počítač', v.account.device_name], ['Stav', STATES[v.status?.state] ?? ''], ['Čeká na odeslání', String(v.status?.waiting ?? 0)]];
  for (const [k, text] of rows) { add(dl, 'dt', k); add(dl, 'dd', text); }
  $('problemy').hidden = v.problems.length === 0;
  const list = $('problemy').querySelector('ul');
  list.replaceChildren();
  for (const p of v.problems) {
    const li = add(list, 'li', '');
    add(li, 'b', `${TYPES[p.type] ?? 'Položka'}: ${p.title || 'Bez názvu'}`);
    add(li, 'p', p.error);
    const button = (text, how, cls) => { const b = add(li, 'button', text); b.className = cls; b.addEventListener('click', () => window.orca.vyresit(p.seq, how)); };
    if (p.can_copy) button('Uložit jako novou poznámku', 'copy', '');
    button('Zkusit znovu', 'retry', 'vedlejsi');
    button('Zahodit', 'discard', 'vedlejsi');
  }
  $('limit').value = JSON.stringify(v.file_limit);
  $('misto').textContent = `Soubory teď v počítači zabírají ${size(v.files_size)}.`;
  $('verze').textContent = `Verze aplikace ${v.version}`;
}
window.orca.onStav(show);
window.orca.stav().then((r) => r.ok && show(r.value));
