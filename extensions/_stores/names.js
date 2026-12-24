/** A name for comparing: no case, trademark signs, accents, spaces or punctuation. */
const nameKey = name => String(name || '').normalize('NFKD').replace(/[™®©]|\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

module.exports = { nameKey };
