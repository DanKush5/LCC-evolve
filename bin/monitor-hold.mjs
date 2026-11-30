// bin/monitor-hold.mjs: unattended drain-hold fallback (see docs/monitor-spec.md).
import { readState, writeState, openAlerts } from './monitor.mjs';
import { waiterAlive } from './monitor-wait.mjs';
import { monitorOpts } from './monitor-checks.mjs';

/**
 * unattended(ctx, activeKeys) -> string
 * 
 * For each open unacked 'act' alert older than o.unattendedMin minutes,
 * or any open act alert older than 1 minute when !waiterAlive:
 *   - If o.unattendedAction==='hold' and state.hold is null and !ctx.readHold():
 *     - Set hold with ctx.setHold('monitor: '+title)
 *     - state.hold={alertId, key, at, freeSince: null}
 *     - Notify owner if o.notifyOwner
 * 
 * Clearing: when state.hold is set and its key is NOT in activeKeys:
 *   - Set freeSince once
 *   - When freeSince older than o.holdClearMin and ctx.readHold()?.by==='monitor':
 *     - ctx.clearHold()
 *     - ack(home, alertId, now)
 *     - state.hold=null
 *   - If key active again, reset freeSince to null
 * 
 * A hold set by anyone else is never touched.
 * unattendedAction 'none' sets nothing.
 * No waiter + act alert -> hold after 1 minute.
 */
export function unattended(ctx, activeKeys) {
  const now = ctx.now ?? Date.now;
  const o = monitorOpts(ctx.cfg);
  
  // 'none' (default since 2026-11-29: production never halts on an alert): set nothing, and release a hold the monitor
  // itself set under an earlier policy. The alert stays open for the manager/architect.
  if (o.unattendedAction === 'none') {
    const st = readState(ctx.home);
    // a recorded hold with no live hold behind it is stale (hold expired / server restarted): drop the record
    if (st.hold && !ctx.readHold()) {
      writeState(ctx.home, { ...st, hold: null });
      return 'Dropped stale monitor hold record (no live hold)';
    }
    if (st.hold && ctx.readHold()?.by === 'monitor') {
      ctx.clearHold();
      writeState(ctx.home, { ...st, hold: null });
      return 'Cleared monitor hold (unattendedAction none)';
    }
    return '';
  }
  
  const state = readState(ctx.home);
  const openAlertsList = openAlerts(ctx.home);
  let actionTaken = '';
  
  // Determine if waiter is alive
  const waiterAliveNow = waiterAlive(ctx.home, now);
  
  // Find act alerts that need attention
  // - older than o.unattendedMin minutes, OR
  // - older than 1 minute when !waiterAlive
  const nowMs = now();
  const unattendedMinMs = o.unattendedMin * 60 * 1000;
  const oneMinMs = 60 * 1000;
  
  const alertsToProcess = openAlertsList.filter(a => {
    if (a.sev !== 'act') return false;
    const age = nowMs - a.ts;
    if (waiterAliveNow) {
      return age >= unattendedMinMs;
    }
    return age >= oneMinMs;
  });
  
  // For each qualifying alert, try to set hold
  for (const alert of alertsToProcess) {
    const title = alert.title || '';
    const holdKey = 'monitor: ' + title;
    
    // Check if we should set hold
    if (o.unattendedAction === 'hold' && 
        !state.hold && 
        !ctx.readHold()) {
      
      ctx.setHold(holdKey);
      state.hold = {
        alertId: alert.id,
        key: alert.key,
        at: nowMs,
        freeSince: null,
      };
      writeState(ctx.home, state);
      
      // Notify owner if configured
      if (o.notifyOwner) {
        ctx.notify(title, `Unattended hold for ${title}`);
      }
      
      actionTaken = `Set hold: ${title} (${alert.id})`;
      break; // Only set one hold at a time
    }
  }
  
  // If we have a hold, check if we should clear it
  if (state.hold) {
    const hold = state.hold;
    const alert = openAlertsList.find(a => a.id === hold.alertId);
    
    // Alert no longer exists - key definitely not in activeKeys, set freeSince
    if (!alert) {
      if (hold.freeSince === null) {
        hold.freeSince = nowMs;
        writeState(ctx.home, state);
      }
      
      // Check if we should clear the hold based on freeSince threshold
      if (hold.freeSince !== null && 
          (nowMs - hold.freeSince) >= o.holdClearMin * 60 * 1000 &&
          ctx.readHold()?.by === 'monitor') {
        
        ctx.clearHold();
        writeState(ctx.home, { ...state, hold: null });
        
        // Ack the alert (it is already gone from the open list; ack by the recorded id)
        ctx.ack(ctx.home, hold.alertId, nowMs);

        actionTaken = `Cleared hold (key inactive for ${o.holdClearMin}min)`;
      }
    }

    // Alert exists, check if key is in activeKeys
    if (alert && !activeKeys.includes(alert.key)) {
      // Key is no longer active, set freeSince
      if (hold.freeSince === null) {
        hold.freeSince = nowMs;
        writeState(ctx.home, state);
      }
      
      // Check if we should clear the hold
      if (hold.freeSince !== null && 
          (nowMs - hold.freeSince) >= o.holdClearMin * 60 * 1000 &&
          ctx.readHold()?.by === 'monitor') {
        
        ctx.clearHold();
        writeState(ctx.home, { ...state, hold: null });
        
        // Ack the alert
        ctx.ack(ctx.home, alert.id, nowMs);
        
        actionTaken = `Cleared hold (key inactive for ${o.holdClearMin}min)`;
      }
    } else if (alert && activeKeys.includes(alert.key)) {
      // Key is active again, reset freeSince
      if (hold.freeSince !== null) {
        hold.freeSince = null;
        writeState(ctx.home, state);
      }
    }
  }
  
  return actionTaken;
}
