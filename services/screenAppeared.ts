type Listener = () => void;

const listeners = new Set<Listener>();

/** A root stack screen finished appearing. */
export function notifyScreenAppeared(): void {
  listeners.forEach((listener) => listener());
}

export function onScreenAppeared(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
