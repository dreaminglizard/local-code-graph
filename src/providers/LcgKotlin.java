package lcg;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Set;
import org.jetbrains.kotlin.compiler.plugin.CompilerPluginRegistrar;
import org.jetbrains.kotlin.config.CompilerConfiguration;
import org.jetbrains.kotlin.backend.common.extensions.IrGenerationExtension;
import org.jetbrains.kotlin.KtSourceElement;
import org.jetbrains.kotlin.fir.FirSession;
import org.jetbrains.kotlin.fir.analysis.checkers.MppCheckerKind;
import org.jetbrains.kotlin.fir.analysis.checkers.context.CheckerContext;
import org.jetbrains.kotlin.fir.analysis.checkers.expression.ExpressionCheckers;
import org.jetbrains.kotlin.fir.analysis.checkers.expression.FirExpressionChecker;
import org.jetbrains.kotlin.fir.analysis.extensions.FirAdditionalCheckersExtension;
import org.jetbrains.kotlin.fir.declarations.FirFile;
import org.jetbrains.kotlin.fir.expressions.FirFunctionCall;
import org.jetbrains.kotlin.fir.expressions.FirPropertyAccessExpression;
import org.jetbrains.kotlin.fir.expressions.FirQualifiedAccessExpression;
import org.jetbrains.kotlin.fir.extensions.FirExtensionRegistrar;
import org.jetbrains.kotlin.fir.extensions.FirExtensionRegistrarAdapter;
import org.jetbrains.kotlin.fir.references.FirReference;
import org.jetbrains.kotlin.fir.references.FirResolvedNamedReference;
import org.jetbrains.kotlin.fir.references.FirResolvedErrorReference;
import org.jetbrains.kotlin.fir.resolve.providers.FirProviderKt;
import org.jetbrains.kotlin.fir.symbols.impl.FirCallableSymbol;
import org.jetbrains.kotlin.diagnostics.DiagnosticReporter;
import kotlin.jvm.functions.Function1;

// Kotlin 2.3.20 K2 checker. Reads FIR after overload resolution and emits only
// source identity and positions. No reflection on compiled project classes.
public final class LcgKotlin extends CompilerPluginRegistrar {
    @Override public boolean getSupportsK2() { return true; }
    @Override public String getPluginId() { return "local-code-graph"; }
    @Override public void registerExtensions(ExtensionStorage s, CompilerConfiguration config) {
        s.registerExtension(FirExtensionRegistrarAdapter.Companion, new Registrar());
        // FIR analysis and diagnostics are complete before this hook. Drop
        // only the disposable in-memory IR, to avoid emitting user bytecode.
        s.registerExtension(IrGenerationExtension.Companion, (module, context) -> {
            System.out.println("LCG-FIR-DONE\t" + module.getFiles().size());
            module.getFiles().clear();
        });
        System.out.println("LCG-K2\t2.3.20");
    }

    public static final class Registrar extends FirExtensionRegistrar {
        @Override protected void configurePlugin(ExtensionRegistrarContext c) {
            c.plusAdditionalCheckersExtension((Function1<FirSession, FirAdditionalCheckersExtension>) Checks::new);
        }
    }
    public static final class Checks extends FirAdditionalCheckersExtension {
        private final ExpressionCheckers checks=new ExpressionCheckers() {
            private final Set<FirExpressionChecker<FirFunctionCall>> calls=Set.of(new Observe<FirFunctionCall>("call"));
            private final Set<FirExpressionChecker<FirPropertyAccessExpression>> reads=Set.of(new Observe<FirPropertyAccessExpression>("reference"));
            @Override public Set<FirExpressionChecker<FirFunctionCall>> getFunctionCallCheckers() {
                return calls;
            }
            @Override public Set<FirExpressionChecker<FirPropertyAccessExpression>> getPropertyAccessExpressionCheckers() {
                return reads;
            }
        };
        public Checks(FirSession s) { super(s); }
        @Override public ExpressionCheckers getExpressionCheckers() { return checks; }
    }
    private static String enc(String str) {
        return Base64.getEncoder().encodeToString(str.getBytes(StandardCharsets.UTF_8));
    }
    private static final class Observe<E extends FirQualifiedAccessExpression> extends FirExpressionChecker<E> {
        private final String kind;
        private final java.util.concurrent.ConcurrentMap<String,String> encodedPaths=new java.util.concurrent.ConcurrentHashMap<>();
        Observe(String k) { super(MppCheckerKind.Common); kind=k; }
        @Override public void check(CheckerContext ctx, DiagnosticReporter reporter, E expr) {
            FirReference ref=expr.getCalleeReference();
            if(!(ref instanceof FirResolvedNamedReference r) || ref instanceof FirResolvedErrorReference) return;
            if(!(r.getResolvedSymbol() instanceof FirCallableSymbol<?> sym)) return;
            KtSourceElement at=r.getSource(), decl=sym.getSource();
            if(at==null || decl==null || ctx.getContainingFileSymbol()==null) return;
            FirFile dest=FirProviderKt.getFirProvider(ctx.getSession()).getFirCallableContainerFile(sym);
            if(dest==null || dest.getSourceFile()==null || ctx.getContainingFileSymbol().getSourceFile()==null) return;
            String source=ctx.getContainingFileSymbol().getSourceFile().getPath();
            String target=dest.getSourceFile().getPath();
            if(source==null || target==null) return;
            System.out.println(String.join("\t","LCG",kind,encodedPaths.computeIfAbsent(source,LcgKotlin::enc),
                ""+at.getStartOffset(),""+at.getEndOffset(),encodedPaths.computeIfAbsent(target,LcgKotlin::enc),
                ""+decl.getStartOffset(),""+decl.getEndOffset(),enc(sym.getName().asString())));
        }
    }
}
