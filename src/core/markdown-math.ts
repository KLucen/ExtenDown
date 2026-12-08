import { markdownLineEnding, markdownSpace } from 'micromark-util-character';
import type { Code, Construct, State, Tokenizer } from 'micromark-util-types';
import type { Processor } from 'unified';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    mathFlow: 'mathFlow';
    mathFlowFence: 'mathFlowFence';
    mathFlowValue: 'mathFlowValue';
  }
}

const dollar = '$'.charCodeAt(0);
const backslash = '\\'.charCodeAt(0);

// Use remark-math's existing Math nodes and inline tokenizer, with a flow
// fence that accepts formula text next to either delimiter.
const tokenize: Tokenizer = function (effects, ok, nok) {
  const context = this;
  let fence = 0;
  let closing = 0;
  let escaped = false;
  let valueOpen = false;

  const close: Construct = {
    partial: true,
    tokenize(closeEffects, closeOk, closeNok) {
      closing = 0;
      return sequence;

      function sequence(code: Code) {
        if (code !== dollar) return closing === fence ? trailing(code) : closeNok(code);
        closing++;
        closeEffects.consume(code);
        return sequence;
      }

      function trailing(code: Code) {
        if (code === null || markdownLineEnding(code)) return closeOk(code);
        if (!markdownSpace(code)) return closeNok(code);
        closeEffects.consume(code);
        return trailing;
      }
    },
  };

  return start;

  function start(code: Code) {
    effects.enter('mathFlow');
    effects.enter('mathFlowFence');
    return opening(code);
  }

  function opening(code: Code) {
    if (code === dollar) {
      fence++;
      effects.consume(code);
      return opening;
    }
    if (fence < 2) return nok(code);
    effects.exit('mathFlowFence');
    // During interruption micromark has only the current line available.
    if (context.interrupt) {
      effects.exit('mathFlow');
      return ok(code);
    }
    return lineStart(code);
  }

  function lineStart(code: Code): ReturnType<State> {
    if (code === null || context.parser.lazy[context.now().line]) return nok(code);
    escaped = false;
    return content(code);
  }

  function content(code: Code): ReturnType<State> {
    if (code === null) return nok(code);
    if (markdownLineEnding(code)) {
      finishValue();
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      return lineStart;
    }
    if (code === dollar && !escaped) return effects.check(close, endValue, literalDollar)(code);
    return consumeValue(code);
  }

  function consumeValue(code: Code): State {
    if (!valueOpen) {
      effects.enter('mathFlowValue');
      valueOpen = true;
    }
    escaped = code === backslash && !escaped;
    effects.consume(code);
    return content;
  }

  function literalDollar(code: Code) {
    // An unmatched delimiter must not absorb following Markdown blocks.
    if (closing >= fence) return nok(code);
    return consumeValue(code);
  }

  function finishValue() {
    if (!valueOpen) return;
    effects.exit('mathFlowValue');
    valueOpen = false;
  }

  function endValue(code: Code) {
    finishValue();
    effects.enter('mathFlowFence');
    return effects.attempt(close, end, nok)(code);
  }

  function end(code: Code) {
    effects.exit('mathFlowFence');
    effects.exit('mathFlow');
    return ok(code);
  }
};

export function remarkMathFences(this: Processor) {
  const data = this.data();
  const extensions = data.micromarkExtensions ??= [];
  extensions.push({
    disable: { null: ['mathFlow'] },
    flow: { [dollar]: { tokenize, concrete: true, name: 'extendownMathFlow' } },
  });
}
