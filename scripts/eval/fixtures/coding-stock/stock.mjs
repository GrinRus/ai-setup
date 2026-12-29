export function reserve(item, quantity) {
  return { ...item, reserved: item.reserved + quantity };
}
