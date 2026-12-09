/**
 * @name Constructor call in a loop body
 * @description Finds a constructor call in an enclosing loop body in the same lexical function.
 * @kind problem
 * @problem.severity recommendation
 * @precision medium
 * @id ad36/allocation-in-loop
 */

import javascript

predicate isInLoopBody(NewExpr allocation, LoopStmt loop) {
  allocation.getParent*() = loop.getBody() and
  allocation.getContainer() = loop.getContainer()
}

from NewExpr allocation
where exists(LoopStmt loop | isInLoopBody(allocation, loop))
select allocation, "Constructor call in a loop body."
