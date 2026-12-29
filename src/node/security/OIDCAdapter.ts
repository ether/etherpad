import {LRUCache} from 'lru-cache';
import type {Adapter, AdapterPayload} from "oidc-provider";

const options = {
  max: 500,
  sizeCalculation: (item: any, key: any) => 1,
  maxSize: 5000,
  ttl: 1000 * 60 * 5,
  allowStale: false,
  updateAgeOnGet: false,
  updateAgeOnHas: false,
}

const epochTime = (date = Date.now()) => Math.floor(date / 1000);
type Storage = LRUCache<string, AdapterPayload | string[] | string>;
const newStorage = (): Storage => new LRUCache<string, AdapterPayload | string[] | string>(options);
const storage = newStorage();

function grantKeyFor(id: string) {
  return `grant:${id}`;
}
function userCodeKeyFor(userCode: string) {
  return `userCode:${userCode}`;
}

class MemoryAdapter implements Adapter {
  private readonly name: string;
  private readonly storage: Storage;

  constructor(name: string, store: Storage = storage) {
    this.name = name;
    this.storage = store;
  }

  key(id: string) {
    return `${this.name}:${id}`;
  }

  destroy(id: string) {
    const key = this.key(id);
    const found = this.storage.get(key) as AdapterPayload | undefined;
    const grantId = found?.grantId;

    if (found?.userCode) {
      this.storage.delete(userCodeKeyFor(found.userCode));
    }

    this.storage.delete(key);

    if (grantId) {
      const grantKey = grantKeyFor(grantId);
      const tokens = this.storage.get(grantKey) as string[] | undefined;
      tokens?.forEach(token => this.storage.delete(token));
      this.storage.delete(grantKey);
    }

    return Promise.resolve();
  }

  consume(id: string) {
    const key = this.key(id);
    const payload = this.storage.get(key) as AdapterPayload | undefined;
    if (payload) {
      payload.consumed = epochTime();
      this.storage.set(key, payload);
    }
    return Promise.resolve();
  }

  find(id: string): Promise<AdapterPayload | void | undefined> {
    if (this.storage.has(this.key(id))) {
      return Promise.resolve(this.storage.get(this.key(id)) as AdapterPayload);
    }
    return Promise.resolve(undefined);
  }

  findByUserCode(userCode: string) {
    const id = this.storage.get(userCodeKeyFor(userCode)) as string;
    return this.find(id);
  }

  upsert(id: string, payload: AdapterPayload, expiresIn: number) {
    const key = this.key(id);

    if (payload.grantId) {
      const grantKey = grantKeyFor(payload.grantId);
      const grant = (this.storage.get(grantKey) as string[]) || [];
      if (!grant.includes(key)) grant.push(key);
      this.storage.set(grantKey, grant);
    }

    if (payload.userCode) {
      this.storage.set(userCodeKeyFor(payload.userCode), id);
    }

    this.storage.set(key, payload, {ttl: expiresIn * 1000});
    return Promise.resolve();
  }

  findByUid(uid: string): Promise<AdapterPayload | void | undefined> {
    for (const [_, value] of this.storage.entries()) {
      if (typeof value === "object" && "uid" in value && value.uid === uid) {
        return Promise.resolve(value as AdapterPayload);
      }
    }
    return Promise.resolve(undefined);
  }

  revokeByGrantId(grantId: string): Promise<void | undefined> {
    const grantKey = grantKeyFor(grantId);
    const grant = this.storage.get(grantKey) as string[] | undefined;
    if (grant) {
      grant.forEach((token) => this.storage.delete(token));
      this.storage.delete(grantKey);
    }
    return Promise.resolve();
  }
}

/**
 * An adapter class with storage of its own. Each provider build gets one, so a provider built again
 * by the in-process restart starts empty (as after a full process restart): login sessions,
 * grants, interactions and tokens of the previous provider are gone, and a request the previous
 * provider is still finishing can only write to the previous storage.
 */
export const createAdapter = (): typeof MemoryAdapter => {
  const store = newStorage();
  return class extends MemoryAdapter {
    constructor(name: string) { super(name, store); }
  };
};

export default MemoryAdapter;
