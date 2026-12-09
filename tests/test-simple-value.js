import { assert } from 'chai'
import {
	Decoder,
	Encoder,
	SimpleValue,
	decode,
	decodeMultiple,
	encode,
	DecoderStream,
	decodeIter
} from '../node-index.js'

const hex = (bytes) => Buffer.from(bytes, 'hex')
// canonical encoding of a simple number: 0..23 in one byte (major type 7), 24..255 with f8
const simpleHex = (n) => (n < 0x18 ? (0xe0 | n).toString(16) : 'f8' + n.toString(16).padStart(2, '0'))

suite('generic CBOR simple values', () => {
	test('the issue examples decode to SimpleValue carrying their number', () => {
		const cases = [['e0', 0], ['f0', 16], ['f820', 32], ['f8ff', 255]]
		for (const [bytes, number] of cases) {
			const value = decode(hex(bytes))
			assert.instanceOf(value, SimpleValue, bytes)
			assert.strictEqual(value.value, number, bytes)
		}
	})

	test('a new SimpleValue encodes to the identical canonical bytes', () => {
		const cases = [['e0', 0], ['f0', 16], ['f820', 32], ['f8ff', 255]]
		for (const [bytes, number] of cases) {
			assert.strictEqual(encode(new SimpleValue(number)).toString('hex'), bytes)
			assert.strictEqual(encode(decode(hex(bytes))).toString('hex'), bytes)
		}
	})

	test('every unassigned simple number 0..255 round-trips byte-identically', () => {
		for (let number = 0; number <= 255; number++) {
			// 20..23 are the predefined false/true/null/undefined values
			if (number >= 20 && number <= 23) continue
			const bytes = simpleHex(number)
			const value = decode(hex(bytes))
			assert.instanceOf(value, SimpleValue, `simple(${number})`)
			assert.strictEqual(value.value, number)
			assert.strictEqual(encode(value).toString('hex'), bytes, `simple(${number}) re-encode`)
		}
	})

	test('predefined simple values keep their boolean/null/undefined behaviour', () => {
		assert.strictEqual(decode(hex('f4')), false)
		assert.strictEqual(decode(hex('f5')), true)
		assert.strictEqual(decode(hex('f6')), null)
		assert.strictEqual(decode(hex('f7')), undefined)
		// the two-byte (f8) encodings of the same predefined numbers mean the same values
		assert.strictEqual(decode(hex('f814')), false)
		assert.strictEqual(decode(hex('f815')), true)
		assert.strictEqual(decode(hex('f816')), null)
		assert.strictEqual(decode(hex('f817')), undefined)
	})

	test('non-canonical f8 encodings of 0..19 preserve the number and canonicalize on encode', () => {
		for (let number = 0; number < 20; number++) {
			const value = decode(hex('f8' + number.toString(16).padStart(2, '0')))
			assert.instanceOf(value, SimpleValue)
			assert.strictEqual(value.value, number)
			assert.strictEqual(encode(value).toString('hex'), simpleHex(number))
		}
	})

	test('simple values are preserved inside nested arrays and objects', () => {
		// [simple(0), simple(16), { b: simple(32) }, simple(255)] with a compact map header
		const source = hex('84e0f0a16162f820f8ff')
		const expected = [new SimpleValue(0), new SimpleValue(16), { b: new SimpleValue(32) }, new SimpleValue(255)]
		const decoded = decode(source)
		assert.deepStrictEqual(decoded, expected)
		assert.instanceOf(decoded[2].b, SimpleValue)

		const compact = new Encoder({ useRecords: false, variableMapSize: true })
		assert.strictEqual(compact.encode(decoded).toString('hex'), source.toString('hex'))

		// the default encoder uses map-16 framing but keeps the simple token bytes
		const reencoded = encode(decoded)
		assert.deepStrictEqual(decode(reencoded), expected)
		assert.ok(reencoded.includes(hex('f820')))
		assert.ok(reencoded.includes(hex('f8ff')))
	})

	test('simple values work with Map decoding, keyMap and record options', () => {
		// map { 'k': simple(0) }
		const mapSource = hex('a1616be0')
		const asMap = new Decoder({ mapsAsObjects: false }).decode(mapSource)
		assert.instanceOf(asMap, Map)
		assert.instanceOf(asMap.get('k'), SimpleValue)
		assert.strictEqual(asMap.get('k').value, 0)

		// keyMap maps integer key 1 back to 'k'; source is map { 1: simple(255) }
		const keyMapDecoder = new Decoder({ keyMap: { k: 1 } })
		const keyed = keyMapDecoder.decode(hex('a101f8ff'))
		assert.instanceOf(keyed.k, SimpleValue)
		assert.strictEqual(keyed.k.value, 255)

		// records embed their structure inline; simple values inside still decode
		const recordEncoder = new Encoder({ useRecords: true })
		const recordSource = recordEncoder.encode({ a: new SimpleValue(32), b: [new SimpleValue(16)] })
		const recordDecoded = new Decoder({ useRecords: true }).decode(recordSource)
		assert.instanceOf(recordDecoded.a, SimpleValue)
		assert.strictEqual(recordDecoded.a.value, 32)
		assert.instanceOf(recordDecoded.b[0], SimpleValue)
		assert.strictEqual(recordDecoded.b[0].value, 16)
	})

	test('decodeMultiple preserves consecutive simple values', () => {
		const source = hex('e0f0f820f8ff')
		const expected = [new SimpleValue(0), new SimpleValue(16), new SimpleValue(32), new SimpleValue(255)]
		assert.deepStrictEqual(decodeMultiple(source), expected)

		const received = []
		decodeMultiple(source, (value) => {
			received.push(value)
			return true
		})
		assert.deepStrictEqual(received, expected)

		// each value re-encodes to its original token sequence
		assert.strictEqual(Buffer.concat(received.map((value) => encode(value))).toString('hex'), source.toString('hex'))
	})

	test('decodeIter reassembles a simple-value sequence split at every offset', () => {
		const sequence = hex('e0f0f820f8ffe3f818')
		const expected = decodeMultiple(sequence)
		for (let split = 1; split < sequence.length; split++) {
			const chunks = [sequence.subarray(0, split), sequence.subarray(split)]
			const values = [...decodeIter(chunks)]
			assert.deepStrictEqual(values, expected, `split at ${split}`)
		}
	})

	test('DecoderStream emits simple values for byte-at-a-time and chunked delivery', async () => {
		const sequence = hex('e0f0f820f8ff')
		const expected = [new SimpleValue(0), new SimpleValue(16), new SimpleValue(32), new SimpleValue(255)]

		for (const chunks of [
			Array.from(sequence, (byte) => Buffer.from([byte])),
			[sequence.subarray(0, 1), sequence.subarray(1, 3), sequence.subarray(3)]
		]) {
			const stream = new DecoderStream()
			const received = []
			let failure
			stream.on('data', (value) => received.push(value))
			stream.on('error', (error) => { failure = error })
			const finished = new Promise((resolve) => stream.on('end', resolve))
			for (const chunk of chunks) stream.write(chunk)
			stream.end()
			await finished
			assert.isUndefined(failure, failure && failure.message)
			assert.deepStrictEqual(received, expected)
		}
	})

	test('nested containers keep simple numbers through every streaming split', async () => {
		// [simple(0), { x: simple(32) }, [simple(16), simple(255)]]
		const source = hex('83e0a16178f82082f0f8ff')
		const expected = decode(source)
		for (let split = 1; split < source.length; split++) {
			const iterated = [...decodeIter([source.subarray(0, split), source.subarray(split)], { mapsAsObjects: true })]
			assert.deepStrictEqual(iterated, [expected], `decodeIter split ${split}`)

			const stream = new DecoderStream({ mapsAsObjects: true })
			const received = []
			let failure
			stream.on('data', (value) => received.push(value))
			stream.on('error', (error) => { failure = error })
			const finished = new Promise((resolve) => stream.on('end', resolve))
			stream.write(source.subarray(0, split))
			stream.write(source.subarray(split))
			stream.end()
			await finished
			assert.isUndefined(failure, failure && failure.message)
			assert.deepStrictEqual(received, [expected], `DecoderStream split ${split}`)
		}
	})

	test('packed references for simple(0..15) still resolve while other simples stay generic', () => {
		// Tag 51 packed table: [values=['outer'], prefixes=[], suffixes=[]], rump is
		// [simple(0) reference, simple(16), simple(32)]; e0 is the packed reference slot.
		const encoder = new Encoder({ useRecords: false })
		const packed = Buffer.concat([
			hex('d83384'),
			Buffer.from(encoder.encode(['outer'])),
			hex('80'),
			hex('80'),
			hex('83e0f0f820')
		])
		const decoded = decode(packed)
		assert.deepStrictEqual(decoded, ['outer', new SimpleValue(16), new SimpleValue(32)])

		// the same e0 byte outside a packed document is the generic simple(0)
		assert.instanceOf(decode(hex('e0')), SimpleValue)
		assert.strictEqual(decode(hex('e0')).value, 0)
	})

	test('a shared packed table loaded via getShared still supplies simple(0..15) references', () => {
		const sharedValues = ['shared-zero', 'shared-one']
		const decoder = new Decoder({
			getShared: () => ({ packedValues: sharedValues })
		})
		// bare e0/e1 consult the on-demand shared table; f0 (simple 16) does not
		assert.strictEqual(decoder.decode(hex('e0')), 'shared-zero')
		assert.strictEqual(decoder.decode(hex('e1')), 'shared-one')
		const generic = decoder.decode(hex('f0'))
		assert.instanceOf(generic, SimpleValue)
		assert.strictEqual(generic.value, 16)
	})

	test('pack encoding treats SimpleValue as a leaf and round-trips non-reference numbers', () => {
		// no repetitive strings => pack mode emits no table, so the simple tokens are literal
		const packedEncoder = new Encoder({ useRecords: false, pack: true })
		const bytes = packedEncoder.encode([new SimpleValue(0), new SimpleValue(32)])
		assert.strictEqual(bytes.toString('hex'), '82e0f820')
		assert.deepStrictEqual(decode(bytes), [new SimpleValue(0), new SimpleValue(32)])

		// simple(16) and simple(32) never collide with the simple(0..15) reference range
		const withRepetition = new Encoder({ useRecords: false, pack: true })
		const packed = withRepetition.encode({ rep: 'repeat-value', again: 'repeat-value', s16: new SimpleValue(16), s32: new SimpleValue(32) })
		const decoded = new Decoder({ mapsAsObjects: true }).decode(packed)
		assert.strictEqual(decoded.rep, 'repeat-value')
		assert.strictEqual(decoded.again, 'repeat-value')
		assert.instanceOf(decoded.s16, SimpleValue)
		assert.strictEqual(decoded.s16.value, 16)
		assert.instanceOf(decoded.s32, SimpleValue)
		assert.strictEqual(decoded.s32.value, 32)
	})

	test('a truncated f8 header is a deterministic incomplete error', async () => {
		assert.throws(() => decode(hex('f8')), /Unexpected end of CBOR data/)
		try {
			decode(hex('f8'))
			assert.fail('decode(0xf8) should throw')
		} catch (error) {
			assert.isTrue(error.incomplete)
		}

		// a stream ending right after f8 reports the truncation through the error event
		const stream = new DecoderStream()
		let streamError
		stream.on('error', (error) => { streamError = error })
		stream.write(hex('f8'))
		stream.end()
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.ok(streamError)
		assert.isTrue(streamError.incomplete)
		assert.match(streamError.message, /Unexpected end of CBOR data/)

		// the missing payload byte arriving in a later chunk completes simple(32)
		const reassembled = new DecoderStream()
		const received = []
		let failure
		reassembled.on('data', (value) => received.push(value))
		reassembled.on('error', (error) => { failure = error })
		const done = new Promise((resolve) => reassembled.on('end', resolve))
		reassembled.write(hex('f8'))
		reassembled.write(hex('20'))
		reassembled.end()
		await done
		assert.isUndefined(failure, failure && failure.message)
		assert.deepStrictEqual(received, [new SimpleValue(32)])
	})

	test('invalid SimpleValue numbers are rejected when encoding', () => {
		assert.throws(() => encode(new SimpleValue(256)), RangeError)
		assert.throws(() => encode(new SimpleValue(-1)), RangeError)
		assert.throws(() => encode(new SimpleValue(1.5)), RangeError)
		assert.throws(() => encode(new SimpleValue('32')), RangeError)
	})
})
