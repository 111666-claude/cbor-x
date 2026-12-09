import { assert } from 'chai'
import { encode, encodeInto, Encoder } from '../node-index.js'
import { encodeInto as encodeIntoFromEncodeModule } from '../encode.js'

// The canonical fixed four-field nested object used by the batch-encoding
// performance acceptance: the single exported encode() output is exactly 52 bytes.
const fixedObject = {
	field1: 1,
	field2: 'value',
	field3: { a: 1, b: 'x' },
	field4: [1, 2, 3]
}
const fixedBytes = encode(fixedObject)

function bytesOf(view) {
	return Buffer.from(view.buffer, view.byteOffset, view.byteLength)
}

suite('encodeInto', () => {
	test('is exported from both entry points and the Encoder prototype', () => {
		assert.isFunction(encodeInto)
		assert.isFunction(encodeIntoFromEncodeModule)
		assert.isFunction(Encoder.prototype.encodeInto)
		// node-index re-exports the same binding from encode.js
		assert.strictEqual(encodeInto, encodeIntoFromEncodeModule)
	})

	test('the fixed four-field object encodes to 52 bytes with encode', () => {
		assert.strictEqual(fixedBytes.length, 52)
		assert.strictEqual(bytesOf(fixedBytes).toString('hex'),
			'b90004666669656c643101666669656c64326576616c7565666669656c6433b9000261610161626178666669656c643483010203')
	})

	test('writes exact encode() bytes at offset 0 into an exactly-sized buffer and returns the length', () => {
		const target = new Uint8Array(52)
		const written = encodeInto(fixedObject, target)
		assert.strictEqual(written, 52)
		assert.deepEqual(bytesOf(target), bytesOf(fixedBytes))
	})

	test('defaults the start offset to 0', () => {
		const target = new Uint8Array(52)
		assert.strictEqual(encodeInto(fixedObject, target, undefined), 52)
		assert.deepEqual(bytesOf(target), bytesOf(fixedBytes))
	})

	test('supports a non-zero start offset and preserves sentinel bytes outside the write region', () => {
		for (const offset of [1, 2, 7, 8, 13, 64]) {
			const tail = 16
			const target = new Uint8Array(offset + 52 + tail)
			target.fill(0xa5)
			const written = encodeInto(fixedObject, target, offset)
			assert.strictEqual(written, 52, `offset ${offset} returns written length`)
			assert.deepEqual(bytesOf(target.subarray(offset, offset + 52)), bytesOf(fixedBytes),
				`offset ${offset} bytes match encode`)
			for (let i = 0; i < offset; i++)
				assert.strictEqual(target[i], 0xa5, `prefix sentinel at ${i} unchanged`)
			for (let i = offset + 52; i < target.length; i++)
				assert.strictEqual(target[i], 0xa5, `tail sentinel at ${i} unchanged`)
		}
	})

	test('accepts an options object carrying the offset', () => {
		const target = new Uint8Array(60).fill(0x11)
		const written = encodeInto(fixedObject, target, { offset: 4 })
		assert.strictEqual(written, 52)
		assert.deepEqual(bytesOf(target.subarray(4, 56)), bytesOf(fixedBytes))
		assert.strictEqual(target[0], 0x11)
		assert.strictEqual(target[3], 0x11)
	})

	test('throws a deterministic RangeError one byte short and leaves all sentinel bytes untouched', () => {
		for (const offset of [0, 1, 8, 33]) {
			const capacity = offset + 52 - 1
			const target = new Uint8Array(capacity)
			target.fill(0xbe)
			const snapshot = Buffer.from(target)
			let error
			try {
				encodeInto(fixedObject, target, offset)
			} catch (e) {
				error = e
			}
			assert.instanceOf(error, RangeError, `offset ${offset} throws RangeError`)
			assert.strictEqual(error.code, 'CBOR_ENCODE_BUFFER_TOO_SMALL')
			assert.strictEqual(error.required, 52)
			assert.strictEqual(error.available, 51)
			assert.strictEqual(error.offset, offset)
			assert.deepEqual(Buffer.from(target), snapshot, `offset ${offset} target unchanged after failure`)
			assert.ok(target.every(b => b === 0xbe), `offset ${offset} sentinels intact`)
			// the same input fails deterministically with the same message
			let second
			try {
				encodeInto(fixedObject, target, offset)
			} catch (e) {
				second = e
			}
			assert.strictEqual(second.message, error.message)
		}
	})

	test('succeeds on the very next call with a fitting buffer after an overflow', () => {
		const small = new Uint8Array(51)
		assert.throws(() => encodeInto(fixedObject, small), /buffer too small/)
		const target = new Uint8Array(64)
		assert.strictEqual(encodeInto(fixedObject, target, 0), 52)
		assert.deepEqual(bytesOf(target.subarray(0, 52)), bytesOf(fixedBytes))
	})

	test('can reuse one buffer for many consecutive encodings', () => {
		const target = new Uint8Array(128).fill(0x77)
		const values = [
			fixedObject,
			{ a: 1, b: 'hello', c: [1, 2, { d: 'x' }] },
			'consecutive repeated text',
			[1, 2, 3, 4],
			{ nested: { deep: { value: true } } }
		]
		for (let i = 0; i < 2000; i++) {
			const value = values[i % values.length]
			const expected = encode(value)
			const written = encodeInto(value, target, 0)
			assert.strictEqual(written, expected.length)
			assert.deepEqual(bytesOf(target.subarray(0, written)), bytesOf(expected))
		}
	})

	test('packs consecutive CBOR records at advancing offsets into one contiguous buffer', () => {
		const count = 500
		const target = new Uint8Array(52 * count)
		let offset = 0
		for (let i = 0; i < count; i++)
			offset += encodeInto(fixedObject, target, offset)
		assert.strictEqual(offset, 52 * count)
		for (let i = 0; i < count; i++)
			assert.deepEqual(bytesOf(target.subarray(i * 52, (i + 1) * 52)), bytesOf(fixedBytes))
	})

	test('produces identical bytes for plain objects, nested arrays and text', () => {
		const values = [
			{},
			{ a: 1 },
			{ a: 1, b: 2, c: 3, d: 4 },
			{ outer: { inner: { deeper: [1, 2, { x: 'y' }] } } },
			[1, 2, 3, 4, 5],
			[['a', ['b', ['c']]], { k: [true, null, 0, -1, 1.5] }],
			'',
			'hello',
			'héllo wörld',
			'日本語テスト',
			'😀🎉🚀',
			'a'.repeat(31),
			'a'.repeat(32),
			'a'.repeat(255),
			'a'.repeat(256),
			'a'.repeat(1000),
			{ text: 'mixed 混合 text 日本語 😀', num: 42, arr: ['x', 'y', 'z'] },
			0, 23, 24, 255, 256, 65535, 65536, 0xffffffff,
			-1, -24, -25, -256, -65537, -4294967296, 1.5, -1.5, 1e20,
			true, false, null, undefined,
			new Uint8Array([0, 1, 2, 255]),
			Buffer.from([10, 20, 30]),
			new Date(0),
			new Map([['a', 1], ['b', { c: 2 }]]),
			new Set([1, 2, 3])
		]
		for (const value of values) {
			const expected = encode(value)
			for (const offset of [0, 3, 11]) {
				const target = new Uint8Array(offset + expected.length)
				const written = encodeInto(value, target, offset)
				assert.strictEqual(written, expected.length, `length for ${String(value).slice(0, 40)}`)
				assert.deepEqual(bytesOf(target.subarray(offset, offset + written)), bytesOf(expected),
					`bytes for ${String(value).slice(0, 40)} at offset ${offset}`)
			}
		}
	})

	test('the Encoder instance method matches that instance encode() under its options', () => {
		const configs = [
			{ useRecords: false },
			{ useRecords: true },
			{ useRecords: false, variableMapSize: true },
			{ useRecords: false, bundleStrings: true },
			{ useRecords: false, mapsAsObjects: true }
		]
		const values = [fixedObject, { a: 1, b: 'hello', c: [1, 'x', { d: true }] }, '重复重复重复', [1, 2, { x: 'y' }]]
		for (const options of configs) {
			const encoder = new Encoder(options)
			for (const value of values) {
				const expected = encoder.encode(value)
				const target = new Uint8Array(8 + expected.length)
				const written = encoder.encodeInto(value, target, 8)
				assert.strictEqual(written, expected.length, `instance length ${JSON.stringify(options)}`)
				assert.deepEqual(bytesOf(target.subarray(8, 8 + written)), bytesOf(expected),
					`instance bytes ${JSON.stringify(options)}`)
			}
		}
	})

	test('validates arguments', () => {
		assert.throws(() => encodeInto(fixedObject, new ArrayBuffer(64)), TypeError)
		assert.throws(() => encodeInto(fixedObject, new Uint8Array(8), -1), RangeError)
		assert.throws(() => encodeInto(fixedObject, new Uint8Array(8), 9), RangeError)
		assert.throws(() => encodeInto(fixedObject, new Uint8Array(8), 1.5), RangeError)
		assert.throws(() => encodeInto(fixedObject, new Uint8Array(8), 'nope'), RangeError)
	})
})
