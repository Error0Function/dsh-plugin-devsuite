export default {
  tool: 'text_digest',
  cases: {
    empty: {
      input: { text: '' },
      expected: { codePoints: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
    },
    ascii: {
      input: { text: 'hello' },
      expected: { codePoints: 5, sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' },
    },
    unicode: {
      input: { text: 'Café lights 💡 — on at 6.' },
      expected: { codePoints: 24, sha256: 'caaefde65a07c418c9292fd37f20ee20494bdcbe12f8ec878ca0a7e2ee12da56' },
    },
    combining: {
      input: { text: 'e\u0301' },
      expected: { codePoints: 2, sha256: 'bf12767b0f2a56b2190075bae8169f656e3ce8d6357d4aff184bc6c7ea48f9f6' },
    },
    render: {
      input: { text: 'A💡' },
      expected: { codePoints: 2, sha256: '3f2b64589bd3572a11791b4d98bc4479668bfd8f6365d1d7d132e4c18167205f' },
      rendered: 'SHA-256: 3f2b64589bd3572a11791b4d98bc4479668bfd8f6365d1d7d132e4c18167205f\nCode points: 2',
    },
  },
}
