export function parseToolJson(raw, repairTrailingBrace = false) {
  try { return { input: JSON.parse(raw) }; }
  catch (error) {
    if (repairTrailingBrace && typeof raw === 'string' && raw.trimEnd().endsWith('}')) {
      try {
        const input = JSON.parse(raw.trimEnd().slice(0, -1));
        if (input && typeof input === 'object' && !Array.isArray(input)) {
          return { input, argumentRepair: 'extra_closing_brace' };
        }
      } catch { /* Keep the original error. */ }
    }
    throw error;
  }
}

export function parseWebToolJson(raw, name) {
  return parseToolJson(raw, name === 'run_command' || name === 'update_plan');
}
