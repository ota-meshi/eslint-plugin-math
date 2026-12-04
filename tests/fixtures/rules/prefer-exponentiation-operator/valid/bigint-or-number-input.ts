/* {} */
// The operand may be a Number or a BigInt, so neither `t ** 2` nor `t ** 2n` is safe.
function g<T extends number | bigint>(t: T) {
  return t * t;
}

function h(t: number | bigint) {
  return t * t * t;
}
