/**
 * @name WebGL readPixels with a local context origin
 * @description Finds direct readPixels calls on a local context or one constant alias.
 * @kind problem
 * @problem.severity recommendation
 * @precision medium
 * @id ad36/webgl-sync-readback
 */

import javascript

Expr constInitializer(VarAccess access) {
  exists(ConstDeclStmt statement, VariableDeclarator declarator |
    declarator = statement.getADecl() and
    declarator.getBindingPattern().(VarDecl).getVariable() = access.getVariable() and
    result = declarator.getInit()
  )
}

predicate isContextInitializer(Expr initializer) {
  exists(MethodCallExpr getter |
    getter = initializer and getter.getCallee() instanceof DotExpr and
    getter.getMethodName() = "getContext" and
    getter.getArgument(0).(StringLiteral).getValue() = ["webgl", "webgl2", "experimental-webgl"]
  )
}

from MethodCallExpr call, VarAccess receiver, Expr initializer
where
  call.getCallee() instanceof DotExpr and call.getMethodName() = "readPixels" and
  receiver = call.getReceiver() and initializer = constInitializer(receiver) and
  (isContextInitializer(initializer) or isContextInitializer(constInitializer(initializer.(VarAccess))))
select call, "Synchronous readPixels call with a local WebGL context origin."
