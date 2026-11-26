import {describeProgress, progressAnnouncement} from './progress.js';
import {presentProgress} from './progress-view.js';

// Both browser views and the polling loop use the same privacy-safe announcement.
export function progressUiState(task, now, connection) {
  const attempt = Array.isArray(task?.attempts) ? task.attempts.at(-1) : null;
  const progress = connection === 'connected' && attempt ? describeProgress(task, attempt, now) : null;
  const view = progress ? presentProgress(progress) : null;
  let announcement = progressAnnouncement(task, progress, connection);
  if (connection === 'connected' && task?.live?.stopping === true) {
    announcement = progress?.failed
      ? 'Attempt failed. Stop is still pending confirmation.'
      : 'Stop requested. Waiting for confirmation.';
  } else if (view && task.live?.control?.inputMode==='scoped' && task.live.control.paused===true) {
    const explanation=task.live.control.owner==='None'?'Choose Resume checks and confirm.'
      :'Release terminal control, then confirm Resume checks.';
    const unavailable=new Set(['Rate','Current step ETA','Overall ETA','Projected local completion']);
    return {view:{...view,status:'Paused for terminal control',phase:'waiting',stalled:false,explanation,
      pairs:view.pairs.map(([label,value])=>[label,unavailable.has(label)?'Unavailable while checks are paused.':value])},
      announcement:'Checks paused. '+explanation};
  } else if (connection === 'connected' && task?.status === 'running' && !progress) {
    announcement = 'Progress is unavailable.';
  }
  return {view, announcement};
}

// Read the observation clock after the asynchronous task response has arrived.
export function progressAfterRead(task, connection, clock = Date.now) {
  return progressUiState(task, clock(), connection).announcement;
}
