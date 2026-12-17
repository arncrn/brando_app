const approvedImportChoices = Object.freeze({
  types: Object.freeze([
    'Backpack', 'Bag', 'Belt', 'Dress', 'Gloves', 'Hat', 'Jacket', 'Jewelry', 'Pajamas',
    'Panties', 'Pants', 'Shoes', 'Shorts', 'Skirt', 'Sunglasses', 'Swimsuit', 'Top', 'Umbrella',
  ]),
  colors: Object.freeze([
    'Black', 'Blue', 'Brown', 'Gold', 'Gray', 'Green', 'Navy', 'Orange',
    'Peach', 'Pink', 'Purple', 'Red', 'Silver', 'Tan', 'White', 'Yellow',
  ]),
});
const importTypes = new Set(approvedImportChoices.types);
const importColors = new Set(approvedImportChoices.colors);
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

function reviewItemChoices(items) {
  if (!Array.isArray(items) || items.length > 100) return [];
  return items.flatMap((item, index) => {
    if (!item) return [];
    const issues = [];
    if (typeof item.type === 'string' && !importTypes.has(item.type)) {
      issues.push({ path: `items[${index}].type`, kind: 'review', message: `“${item.type}” is not an approved type. Choose one from Brando.` });
    }
    if (typeof item.colors === 'string') {
      const unknown = splitColors(item.colors).filter((color) => !importColors.has(color));
      if (unknown.length) {
        issues.push({ path: `items[${index}].colors`, kind: 'review', message: `Choose approved colors instead of ${unknown.map((color) => `“${color}”`).join(', ')}.` });
      }
    }
    return issues;
  });
}

module.exports = { approvedImportChoices, readItemChoices, reviewItemChoices, splitColors };
