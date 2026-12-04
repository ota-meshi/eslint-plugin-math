/* {} */
// Fixing these would make the exponent a Number for a BigInt operand.
Math.pow(3n, 2n);
Math.pow(BigInt(x), 2);

BigInt(x) ** 0.5;
