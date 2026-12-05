import { autorun, toJS } from 'mobx';
import { get, set } from 'idb-keyval';

interface Persistable {
  serialize(): unknown[];
  hydrate(data: unknown[]): void;
}

export function persistStore<T extends Persistable>(store: T, key: string) {
  get(key).then((cached: unknown) => {
    if (!Array.isArray(cached) || cached.length === 0) return;
    if (store.serialize().length > 0) return;
    store.hydrate(cached as unknown[]);
  });

  autorun(
    () => {
      const data = JSON.parse(JSON.stringify(toJS(store.serialize())));
      if (data.length === 0) return;
      set(key, data);
    },
    { delay: 1000 },
  );
}
