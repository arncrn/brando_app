const splitColors = (value) => value.split(',').map((color) => color.trim());

async function readItemChoices(db) {
  const { rows } = await db.query(`SELECT DISTINCT 'type' AS kind, type AS value FROM clothing WHERE type IS NOT NULL
    UNION ALL SELECT DISTINCT 'color', colors FROM clothing WHERE colors IS NOT NULL`);
  const types = new Set();
  const colors = new Set();
  for (const { kind, value } of rows) {
    if (kind === 'type') types.add(value.trim());
    else for (const color of splitColors(value)) colors.add(color);
  }
  const sorted = (labels) => [...labels].filter(Boolean).sort((a, b) => a.localeCompare(b));
  return { types: sorted(types), colors: sorted(colors) };
}

function reviewItemChoices(items, choices) {
  if (!Array.isArray(items) || items.length > 100) return [];
  const types = new Set(choices.types);
  const colors = new Set(choices.colors);
  return items.flatMap((item, index) => {
    if (!item) return [];
    const issues = [];
    if (typeof item.type === 'string' && !types.has(item.type)) {
      issues.push({ path: `items[${index}].type`, kind: 'review', message: `“${item.type}” is not an existing type. Choose one from Brando.` });
    }
    if (typeof item.colors === 'string') {
      const unknown = splitColors(item.colors).filter((color) => !colors.has(color));
      if (unknown.length) {
        issues.push({ path: `items[${index}].colors`, kind: 'review', message: `Choose existing colors instead of ${unknown.map((color) => `“${color}”`).join(', ')}.` });
      }
    }
    return issues;
  });
}

module.exports = { readItemChoices, reviewItemChoices, splitColors };
