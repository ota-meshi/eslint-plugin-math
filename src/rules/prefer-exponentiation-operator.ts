import type { TSESTree } from "@typescript-eslint/types";
import { createRule } from "../utils";
import type { TransformingToExponentiation } from "../utils/operator";
import { getInfoForTransformingToExponentiation } from "../utils/operator";
import {
  Precedence,
  existComment,
  getPrecedence,
  isGlobalMethodCall,
  isWrappedInParenOrComma,
} from "../utils/ast";
import type { Rule } from "eslint";
import { findVariable } from "@eslint-community/eslint-utils";
import { buildTypeTracer } from "eslint-type-tracer";
import { getIdText } from "../utils/messages";

export default createRule("prefer-exponentiation-operator", {
  meta: {
    docs: {
      description:
        "enforce the use of exponentiation (`**`) operator instead of other calculations",
      categories: [],
    },
    fixable: "code",
    hasSuggestions: true,
    schema: [],
    messages: {
      canUseExponentiationInsteadOfExpression:
        "Can use '{{id}} ** {{exponent}}' instead of '{{expression}}'.",
      canUseExponentiationInsteadOfMathPow:
        "Can use '{{id}} ** {{exponent}}' instead of 'Math.pow({{id}}, {{exponent}})'.",
      replace: "Replace using '{{id}} ** {{exponent}}'.",
    },
    type: "suggestion",
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const typeTracer = buildTypeTracer(sourceCode);

    const reportedBinaryExpressions = new Set<TSESTree.BinaryExpression>();

    /**
     * Verify if the given node can be converted to `a ** b`.
     */
    function verifyForExpression(node: TSESTree.Expression) {
      const transform = getInfoForTransformingToExponentiation(
        node,
        sourceCode,
      );
      if (!transform) return;

      const leftKind = getNumericKind(transform.left);
      if (
        leftKind === "mixed" ||
        (leftKind === "bigint" && transform.from !== "*") ||
        (transform.from === "pow" && getNumericKind(transform.right) !== null)
      ) {
        // Do not report when the fix could throw a TypeError.
        // - An operand that may be either a Number or a BigInt: `t ** 2`
        //   throws for a BigInt and `t ** 2n` throws for a Number.
        // - `Math.pow()` and `**` with a Number exponent throw for a BigInt.
        return;
      }
      // For a BigInt operand, `x * x` is fixed to `x ** 2n`.
      const exponentSuffix = leftKind === "bigint" ? "n" : "";

      if (transform.from === "*" || transform.from === "nesting**") {
        reportedBinaryExpressions.add(transform.node);
        const { parent } = transform.node;
        if (
          parent.type === "BinaryExpression" &&
          reportedBinaryExpressions.has(parent)
        ) {
          // Already reported
          return;
        }
      }

      const hasComment = existComment(node, sourceCode);

      const fix = (fixer: Rule.RuleFixer) => {
        let left = sourceCode.getText(transform.left);
        let right =
          transform.from === "*" || transform.from === "nesting**"
            ? `${transform.right}${exponentSuffix}`
            : sourceCode.getText(transform.right);
        const leftPrecedence = getPrecedence(transform.left, sourceCode);
        if (
          leftPrecedence.precedence <= Precedence.exponentiation ||
          // The left-hand side cannot have precedence 14.
          leftPrecedence.precedence === Precedence.prefixOperators
        ) {
          left = `(${left})`;
        }
        if (transform.from === "pow") {
          if (
            Precedence.exponentiation >
            getPrecedence(transform.right, sourceCode).precedence
          ) {
            right = `(${right})`;
          }
        }
        let expression = `${left} ** ${right}`;
        if (!isWrappedInParenOrComma(node, sourceCode)) {
          const parent = node.parent;
          if (parent.type === "ClassDeclaration") {
            expression = `(${expression})`;
          } else if (parent.type.endsWith("Expression")) {
            const parentPrecedence = getPrecedence(parent, sourceCode);
            if (parentPrecedence.precedence > Precedence.exponentiation) {
              expression = `(${expression})`;
            } else if (
              parentPrecedence.precedence === Precedence.exponentiation &&
              !(
                parent.type === "BinaryExpression" &&
                parent.operator === "**" &&
                parent.right === node
              )
            ) {
              expression = `(${expression})`;
            }
          }
        }

        return fixer.replaceText(node, expression);
      };

      const data = getMessageData(transform, exponentSuffix);
      context.report({
        node,
        messageId:
          transform.from === "*" || transform.from === "nesting**"
            ? "canUseExponentiationInsteadOfExpression"
            : "canUseExponentiationInsteadOfMathPow",
        data,
        fix: !hasComment ? fix : null,
        suggest: hasComment ? [{ messageId: "replace", data, fix }] : null,
      });
    }

    /**
     * Returns whether the given expression is known to be a BigInt, may be
     * either a Number or a BigInt ("mixed"), or is not known to be a BigInt (null).
     */
    function getNumericKind(
      node: TSESTree.Expression,
    ): "bigint" | "mixed" | null {
      if (node.type === "Literal" && typeof node.value === "bigint") {
        return "bigint";
      }
      if (isGlobalMethodCall(node, "BigInt", sourceCode)) {
        return "bigint";
      }
      const types = typeTracer(node);
      if (types.includes("BigInt")) {
        return types.some((type) => type !== "BigInt") ? "mixed" : "bigint";
      }
      if (node.type === "Identifier") {
        return getKindFromTypeAnnotation(node);
      }
      return null;
    }

    /**
     * Gets the kind from the type annotation of the variable of the given
     * identifier. A type parameter is resolved to its constraint.
     */
    function getKindFromTypeAnnotation(
      node: TSESTree.Identifier,
    ): "bigint" | "mixed" | null {
      const variable = findVariable(sourceCode.getScope(node), node);
      for (const def of variable?.defs ?? []) {
        const id = def.name as TSESTree.Node & {
          typeAnnotation?: TSESTree.TSTypeAnnotation;
        };
        if (id.type !== "Identifier" || !id.typeAnnotation) continue;
        const kinds = collectKinds(id.typeAnnotation.typeAnnotation, id);
        if (kinds.has("bigint")) {
          return kinds.has("other") ? "mixed" : "bigint";
        }
      }
      return null;
    }

    /**
     * Collects "bigint" for `bigint`, and "other" for any other type, from the given type node.
     */
    function collectKinds(
      type: TSESTree.TypeNode,
      from: TSESTree.Node,
      kinds = new Set<"bigint" | "other">(),
    ): Set<"bigint" | "other"> {
      if (type.type === "TSBigIntKeyword") {
        kinds.add("bigint");
      } else if (type.type === "TSUnionType") {
        for (const t of type.types) collectKinds(t, from, kinds);
      } else if (
        type.type === "TSTypeReference" &&
        type.typeName.type === "Identifier"
      ) {
        const constraint = findTypeParameterConstraint(
          type.typeName.name,
          from,
        );
        if (constraint) {
          collectKinds(constraint, from, kinds);
        } else {
          kinds.add("other");
        }
      } else {
        kinds.add("other");
      }
      return kinds;
    }

    /**
     * Finds the constraint of the type parameter with the given name that is in scope at the given node.
     */
    function findTypeParameterConstraint(
      name: string,
      from: TSESTree.Node,
    ): TSESTree.TypeNode | null {
      for (let n: TSESTree.Node | undefined = from; n; n = n.parent) {
        const typeParameters = (
          n as { typeParameters?: TSESTree.TSTypeParameterDeclaration }
        ).typeParameters;
        const param = typeParameters?.params?.find((p) => p.name.name === name);
        if (param) return param.constraint ?? null;
      }
      return null;
    }

    /**
     * Get the message data from the given information.
     */
    function getMessageData(
      info: TransformingToExponentiation,
      exponentSuffix: string,
    ) {
      const id = getIdText(info.left, "n");
      let expression: string, exponent: string;
      if (info.from === "*" || info.from === "nesting**") {
        const exponentNum = info.right;
        expression =
          info.from === "*"
            ? Array<string>(exponentNum).fill(id).join(" * ")
            : `${id} ** ${exponentNum}`;
        exponent = `${exponentNum}${exponentSuffix}`;
      } else {
        expression = "";
        exponent =
          info.right.type === "Literal"
            ? info.right.raw
            : getIdText(info.right, id !== "x" ? "x" : "y");
      }
      return {
        id,
        exponent,
        expression,
      };
    }

    return {
      ":expression"(node: TSESTree.Expression) {
        verifyForExpression(node);
      },
    };
  },
});
