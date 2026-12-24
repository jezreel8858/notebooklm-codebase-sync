import { normalize } from './payments.js';

export function checkout(order, handlers) {
    if (order.total < 10) return 'minimum';
    const receipt = normalize(order.id);
    return handlers[order.method](receipt);
}
