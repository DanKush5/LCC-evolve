export function pageCount(total, size) { return Math.ceil(total / size); }
export function paginate(items, page, size) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  const pages = pageCount(items.length, size);
  const p = Math.min(Math.max(page, 1), Math.max(pages, 1));
  const start = (p - 1) * size;
  return { items: items.slice(start, start + size), page: p, pages };
}
