export class OverlayMap<K, V> implements Map<K, V> {
	readonly puts = new Map<K, V>();
	readonly deletes = new Set<K>();
	cleared = false;
	private _size: number;
	private readonly wrapReadValue?: (key: K, value: V, map: OverlayMap<K, V>) => V;

	constructor(
		readonly base: ReadonlyMap<K, V>,
		wrapReadValue?: (key: K, value: V, map: OverlayMap<K, V>) => V,
	) {
		this._size = base.size;
		if (wrapReadValue) {
			this.wrapReadValue = wrapReadValue;
		}
	}

	get dirty(): boolean {
		return this.cleared || this.puts.size > 0 || this.deletes.size > 0;
	}

	get size(): number {
		return this._size;
	}

	has(key: K): boolean {
		if (this.puts.has(key)) return true;
		if (this.cleared || this.deletes.has(key)) return false;
		return this.base.has(key);
	}

	get(key: K): V | undefined {
		if (this.puts.has(key)) return this.puts.get(key);
		if (this.cleared || this.deletes.has(key)) return undefined;
		const val = this.base.get(key);
		if (val === undefined) return undefined;
		return this.wrapReadValue ? this.wrapReadValue(key, val, this) : val;
	}

	set(key: K, value: V): this {
		if (!this.has(key)) {
			this._size += 1;
		}
		this.deletes.delete(key);
		this.puts.set(key, value);
		return this;
	}

	getOrInsert(key: K, value: V): V {
		return this.getOrInsertComputed(key, () => value);
	}

	getOrInsertComputed(key: K, compute: (key: K) => V): V {
		if (this.has(key)) return this.get(key) as V;
		const value = compute(key);
		this.set(key, value);
		return value;
	}

	delete(key: K): boolean {
		if (!this.has(key)) return false;
		this._size -= 1;
		this.puts.delete(key);
		if (!this.cleared && this.base.has(key)) {
			this.deletes.add(key);
		}
		return true;
	}

	clear(): void {
		if (this._size === 0 && !this.dirty) return;
		this.cleared = true;
		this.puts.clear();
		this.deletes.clear();
		this._size = 0;
	}

	*entries(): MapIterator<[K, V]> {
		const initialPuts = this.puts.size > 0 ? [...this.puts.entries()] : null;
		if (!this.cleared) {
			for (const [k, v] of this.base) {
				if (!this.deletes.has(k) && !this.puts.has(k)) {
					yield [k, this.wrapReadValue ? this.wrapReadValue(k, v, this) : v];
				}
			}
		}
		if (initialPuts) {
			for (const [k] of initialPuts) {
				if (this.puts.has(k)) {
					yield [k, this.puts.get(k) as V];
				}
			}
		}
	}

	*keys(): MapIterator<K> {
		for (const [k] of this.entries()) yield k;
	}

	*values(): MapIterator<V> {
		for (const [, v] of this.entries()) yield v;
	}

	forEach(callbackfn: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown): void {
		for (const [k, v] of this.entries()) {
			callbackfn.call(thisArg, v, k, this);
		}
	}

	[Symbol.iterator](): MapIterator<[K, V]> {
		return this.entries();
	}

	get [Symbol.toStringTag](): string {
		return "Map";
	}

	applyTo(target: Map<K, V>, cloneValue?: (v: V) => V): void {
		if (this.cleared) {
			target.clear();
		} else {
			for (const k of this.deletes) {
				target.delete(k);
			}
		}
		for (const [k, v] of this.puts) {
			target.set(k, cloneValue ? cloneValue(v) : v);
		}
	}
}
