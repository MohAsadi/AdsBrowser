// Tiny synchronous event bus: lets low-level modules (data loading, actions) request a re-render
// without importing the views that implement it (keeps the module graph acyclic).
const handlers = new Map();
export function on(name, fn) { (handlers.get(name) || handlers.set(name, []).get(name)).push(fn); }
export function emit(name, arg) { for (const fn of handlers.get(name) || []) fn(arg); }
