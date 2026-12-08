import { markdownLineEnding, markdownSpace } from 'micromark-util-character';
import type { Code, Construct, Event, Resolver, State, Token, TokenizeContext, Tokenizer } from 'micromark-util-types';
import type { Processor } from 'unified';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    mathFlow: 'mathFlow';
    mathFlowFence: 'mathFlowFence';
    mathFlowValue: 'mathFlowValue';
    mathText: 'mathText';
    tableCellDivider: 'tableCellDivider';
    tableDelimiterFiller: 'tableDelimiterFiller';
    tableHead: 'tableHead';
    tableRow: 'tableRow';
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
    // A fence can start a new block just outside a list or quote. Micromark
    // only knows whether this was a lazy continuation after the block starts.
    return content(code);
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

// Stock GFM splits on pipes before tokenizing cell text, and drops cells past
// the header width in the rendered table. Recover an overfull body row only
// when treating its formula pipes as text gives it exactly the expected width.
function restoreMathPipes(events: Event[], context: TokenizeContext): void {
  let columns = 0;
  let dividers: Token[] = [];
  for (const [kind, token] of events) {
    if (kind === 'enter') {
      if (token.type === 'tableHead') columns = 0;
      if (token.type === 'tableDelimiterFiller') columns++;
      if (token.type === 'tableRow') dividers = [];
      if (token.type === 'tableCellDivider') dividers.push(token);
    } else if (token.type === 'tableRow' && columns > 0) {
      restoreRowMathPipes(token, dividers, columns, context);
    }
  }
}

function restoreRowMathPipes(row: Token, dividers: Token[], columns: number, context: TokenizeContext): void {
  if (dividers.length < columns) return;
  const rowText = context.sliceSerialize(row);
  const start = row.start.offset;
  const lastContent = start + rowText.replace(/[ \t]+$/u, '').length;
  const inner = dividers.filter(pipe => pipe.start.offset !== start && pipe.end.offset !== lastContent);
  const overflow = inner.length + 1 - columns;
  if (overflow <= 0) return;

  const formulas = context.parser.text(row.start).write([...context.sliceStream(row), null])
    .filter(([kind, token]) => kind === 'enter' && token.type === 'mathText')
    .map(([, token]) => token)
    // A dollar immediately followed by a digit can be the next cell's price.
    .filter(token => !/[0-9]/u.test(rowText[token.end.offset - start] ?? ''));
  let index = 0;
  const mathPipes = inner.filter(pipe => {
    while (index < formulas.length && formulas[index].end.offset <= pipe.start.offset) index++;
    return index < formulas.length && formulas[index].start.offset < pipe.start.offset;
  });
  if (mathPipes.length === overflow) {
    for (const pipe of mathPipes) pipe.type = 'data';
  }
}

function resolveTableMath(resolve: Resolver): Resolver {
  return (events, context) => {
    restoreMathPipes(events, context);
    return resolve(events, context);
  };
}

export function remarkMathFences(this: Processor) {
  const data = this.data();
  const extensions = data.micromarkExtensions ??= [];
  const table = extensions.flatMap(extension => extension.flow?.null ?? []).find(construct => construct.name === 'table');
  if (table?.resolveAll) table.resolveAll = resolveTableMath(table.resolveAll);
  extensions.push({
    disable: { null: ['mathFlow'] },
    flow: { [dollar]: { tokenize, concrete: true, name: 'extendownMathFlow' } },
  });
}
