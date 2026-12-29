import { reserve } from './stock.mjs';

export function applyReservations(items, requests) {
  return items.map(item => requests.filter(request => request.sku === item.sku)
    .reduce((current, request) => reserve(current, request.quantity), item));
}
