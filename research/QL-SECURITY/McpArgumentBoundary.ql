/**
 * @name MCP argument boundary control
 * @description Checks local argument value flow in the stdio tool dispatcher.
 * @kind table
 * @id yakkuza13/mcp-argument-boundary
 */
import javascript

predicate isToolCallHandler(MethodCallExpr registration) {
  registration.getFile().getRelativePath() = "packages/server/src/mcp.mts" and
  registration.getMethodName() = "setRequestHandler" and
  registration.getArgument(0).(StringLiteral).getValue() = "tools/call"
}

from MethodCallExpr registration, DotExpr argumentsAccess, MethodCallExpr parse, MethodCallExpr dispatch,
  string control, Expr site
where
  isToolCallHandler(registration) and
  argumentsAccess.getParent+() = registration.getArgument(1) and
  argumentsAccess.getPropertyName() = "arguments" and
  parse.getParent+() = registration.getArgument(1) and
  parse.getMethodName() = "safeParse" and
  dispatch.getParent+() = registration.getArgument(1) and
  dispatch.getMethodName() = "invoke" and
  (
    control = "request-to-schema" and site = parse and
    argumentsAccess.flow().(DataFlow::SourceNode).flowsToExpr(parse.getArgument(0))
    or
    control = "schema-result-to-dispatch" and site = dispatch and
    exists(DotExpr data |
      data = dispatch.getArgument(1) and data.getPropertyName() = "data" and
      parse.flow().(DataFlow::SourceNode).flowsToExpr(data.getBase())
    )
    or
    control = "raw-request-to-dispatch" and site = dispatch and
    argumentsAccess.flow().(DataFlow::SourceNode).flowsToExpr(dispatch.getArgument(1))
  )
select control, site
