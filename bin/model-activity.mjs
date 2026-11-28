// The model reports every slot, including requests from clients outside the fleet.
export async function serverActivity(cfg) {
  try {
    const response = await fetch(cfg.baseUrl + '/slots', {
      headers: {authorization:'Bearer ' + cfg.apiKey},
      signal:AbortSignal.timeout(2500)
    });
    if (!response.ok) return null;
    const slots = await response.json();
    if (!Array.isArray(slots)) return null;
    const busyCount = slots.filter(s => s.is_processing).length;
    return {busy:busyCount > 0, busyCount, capacity:slots.length, sig:slots.map(s=>s.id_task ?? '').join(',')};
  } catch { return null; }
}
