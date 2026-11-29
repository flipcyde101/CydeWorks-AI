const $ = id => document.getElementById(id);
const labels = {verified: 'Verified', active: 'Active', waiting: 'Waiting', blocked: 'Blocked', failed: 'Failed'};
const timeFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'short', timeStyle: 'medium'});
const localTime = value => timeFormat.format(new Date(value));
const duration = milliseconds => {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  return [days && days + 'd', hours && hours + 'h', minutes && minutes + 'm', seconds % 60 + 's'].filter(Boolean).join(' ');
};

let snapshot, timer, pending, renderedLedger;
function put(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function renderPackages() {
  if (!snapshot) return;
  const selected = $('filter').value;
  const opened = new Set([...$('packages').querySelectorAll('details[open]')].map(node => node.id));
  const output = document.createDocumentFragment();
  for (const group of snapshot.ledger.packages) {
    const visible = group.checks.filter(check => selected === 'all' || selected === check.state);
    if (!visible.length) continue;
    const row = element('details', 'package');
    row.id = 'package-' + group.id;
    row.open = selected !== 'all' || (renderedLedger ? opened.has(row.id) : group.checks.some(check => check.state === 'active'));
    const title = element('summary');
    const progress = group.checks.filter(check => check.state === 'verified').length + ' / ' + group.checks.length;
    title.append(element('span', 'package-id', group.id), element('span', 'package-title', group.title),
      element('span', 'package-score', progress));
    row.append(title);
    const list = element('ul', 'checks');
    for (const check of visible) {
      const item = element('li', 'check');
      const badge = element('span', 'badge ' + check.state, labels[check.state]);
      const text = element('div');
      text.append(element('h3', null, check.title), element('p', null, check.next));
      if (check.evidence) text.append(element('p', 'evidence', check.evidence));
      item.append(text, badge);
      list.append(item);
    }
    row.append(list);
    output.append(row);
  }
  if (!output.childElementCount) output.append(element('p', 'empty', 'No roadmap checks are in this state.'));
  const focused = document.activeElement?.parentElement?.id;
  $('packages').replaceChildren(output);
  if (focused?.startsWith('package-')) $(focused)?.querySelector('summary')?.focus({preventScroll: true});
}

function render(data) {
  snapshot = data;
  const {ledger, counts, preview, heartbeat} = data;
  const remaining = counts.total - counts.verified;
  put('feed', 'Live status feed');
  $('feed').dataset.state = 'live';
  put('current', ledger.current);
  put('score', counts.verified + ' / ' + counts.total);
  put('progress-caption', counts.verified + ' verified · ' + remaining + ' remaining across ' + counts.packages + ' packages');
  const progress = $('progress');
  progress.max = counts.total;
  progress.value = counts.verified;
  for (const name of ['active', 'waiting', 'blocked', 'failed']) put(name, String(counts[name]));
  put('preview', {offline: 'Offline', ready: 'Responding on port 15371', unknown: 'Unconfirmed'}[preview] ?? 'Unconfirmed');
  put('heartbeat', localTime(heartbeat));
  put('updated', localTime(ledger.updatedAt));
  put('elapsed', duration(Date.parse(heartbeat) - Date.parse(ledger.startedAt)));
  const measured = ledger.activity.filter(item => item.completedChecks > 0);
  const verifiedNow = measured.reduce((sum, item) => sum + item.completedChecks, 0);
  const hours = (Date.parse(heartbeat) - Date.parse(ledger.startedAt)) / 3600000;
  put('rate', measured.length > 1 && hours > 0 ? (verifiedNow / hours).toFixed(1) + ' checks per hour since start' : 'Need two measured completion updates.');
  put('eta', remaining === 0 ? 'Completed ' + localTime(ledger.updatedAt) :
    counts.blocked ? 'Unavailable while ' + counts.blocked + ' checks depend on an approval or qualification.' :
      'Unavailable until the remaining work has measurable durations.');
  if (ledger.updatedAt !== renderedLedger) {
    renderPackages();
    renderedLedger = ledger.updatedAt;
    $('activity').replaceChildren(...[...ledger.activity].reverse().slice(0, 8).map(item => {
      const row = element('li');
      const time = element('time', null, localTime(item.at));
      time.dateTime = item.at;
      row.append(time, element('p', null, item.text));
      return row;
    }));
  }
}
async function refresh() {
  if (pending) return;
  clearTimeout(timer);
  pending = true;
  $('refresh').setAttribute('aria-disabled', 'true');
  try {
    const response = await fetch('/api/status', {cache: 'no-store', credentials:'omit', signal: AbortSignal.timeout(4000)});
    if (!response.ok) throw Error('Delivery status unavailable');
    render(await response.json());
  } catch {
    put('feed', snapshot ? 'Feed interrupted · last update shown' : 'Status feed unavailable · retrying');
    $('feed').dataset.state = 'interrupted';
    put('eta', 'Unavailable until the status feed responds.');
  } finally {
    pending = false;
    $('refresh').removeAttribute('aria-disabled');
    timer = setTimeout(refresh, 5000);
  }
}
$('filter').addEventListener('change', renderPackages);
$('refresh').addEventListener('click', refresh);
void refresh();
