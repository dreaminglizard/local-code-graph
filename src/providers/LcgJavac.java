import com.sun.source.tree.*;
import com.sun.source.util.*;
import javax.lang.model.element.*;
import javax.lang.model.type.TypeKind;
import javax.tools.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

// Use only the JDK and explicitly supplied in-memory sources. Annotation
// processing, plugins, bytecode emission and classpath discovery are disabled.
public class LcgJavac {
    static String esc(String s) { return Base64.getEncoder().encodeToString(s.getBytes(StandardCharsets.UTF_8)); }
    static String file(CompilationUnitTree t) { return Path.of(t.getSourceFile().toUri()).toString(); }
    static final class Visits extends TreePathScanner<Void,Void> {
        final Trees trees;
        final CompilationUnitTree unit;
        final SourcePositions pos;
        final Set<Long> invalid;
        Visits(Trees t, CompilationUnitTree u, Set<Long> errors) {
            this.trees=t; unit=u;pos=t.getSourcePositions();invalid=errors;
        }
        void emit(Tree occurrence, String name, Element e, String kind) {
            if(e==null || e.asType().getKind()==TypeKind.ERROR || name.isEmpty())return;
            if(!EnumSet.of(ElementKind.METHOD,ElementKind.CONSTRUCTOR,ElementKind.FIELD,
                ElementKind.CLASS,ElementKind.RECORD,ElementKind.INTERFACE,ElementKind.ENUM,ElementKind.ENUM_CONSTANT).contains(e.getKind()))return;
            TreePath d=trees.getPath(e);
            if(d==null)return; // JDK or external code
            CompilationUnitTree target=d.getCompilationUnit();
            long start=pos.getStartPosition(target,d.getLeaf()),end=pos.getEndPosition(target,d.getLeaf());
            long hi=pos.getEndPosition(unit,occurrence),lo=hi-name.length();
            if(start<0 || end<=start || lo<0 || hi<=lo || unit.getLineMap()==null)return;
            if(invalid.contains(unit.getLineMap().getLineNumber(lo)))return;
            String dest=e.getKind()==ElementKind.CONSTRUCTOR?e.getEnclosingElement().getSimpleName().toString():e.getSimpleName().toString();
            System.out.println(String.join("\t","LCG",kind,esc(file(unit)),""+lo,""+hi,esc(file(target)),""+start,""+end,esc(dest)));
        }
        public Void visitMethodInvocation(MethodInvocationTree n,Void v) {
            ExpressionTree leaf=n.getMethodSelect();
            String name=leaf instanceof MemberSelectTree a?a.getIdentifier().toString():
                leaf instanceof IdentifierTree b?b.getName().toString():"";
            emit(leaf,name,trees.getElement(getCurrentPath()),"call");
            return super.visitMethodInvocation(n,v);
        }
        public Void visitNewClass(NewClassTree n,Void v) {
            Tree leaf=n.getIdentifier();
            if(leaf instanceof ParameterizedTypeTree p)leaf=p.getType();
            Element e=trees.getElement(getCurrentPath());
            if(e!=null && e.getKind()==ElementKind.CONSTRUCTOR)
                emit(leaf,e.getEnclosingElement().getSimpleName().toString(),e,"call");
            return super.visitNewClass(n,v);
        }
        public Void visitMemberReference(MemberReferenceTree n,Void v) {
            emit(n,n.getName().toString(),trees.getElement(getCurrentPath()),"reference");
            return super.visitMemberReference(n,v);
        }
        void ref(Tree n,String name) {
            TreePath pp=getCurrentPath().getParentPath();
            if(pp==null || pp.getLeaf() instanceof MethodInvocationTree m && m.getMethodSelect()==n ||
               pp.getLeaf() instanceof NewClassTree || pp.getLeaf() instanceof ImportTree)return;
            emit(n,name,trees.getElement(getCurrentPath()),"reference");
        }
        public Void visitIdentifier(IdentifierTree n,Void v) {
            ref(n,n.getName().toString());
            return super.visitIdentifier(n,v);
        }
        public Void visitMemberSelect(MemberSelectTree n,Void v) {
            ref(n,n.getIdentifier().toString());
            return super.visitMemberSelect(n,v);
        }
    }
    public static void main(String[] args) throws Exception {
        JavaCompiler compiler=ToolProvider.getSystemJavaCompiler();
        if(compiler==null)throw new IllegalArgumentException("A full JDK is required.");
        Map<String,Set<Long>> errors=new HashMap<>();
        int[] reported={0};
        DiagnosticListener<JavaFileObject> log=d->{
            if(d.getKind()==Diagnostic.Kind.ERROR && d.getSource()!=null){
                errors.computeIfAbsent(Path.of(d.getSource().toUri()).toString(),k->new HashSet<>()).add(d.getLineNumber());
                if(reported[0]++<80)System.out.println(String.join("\t","LCG-DIAG",esc(Path.of(d.getSource().toUri()).toString()),
                    ""+d.getLineNumber(),""+d.getColumnNumber(),d.getCode()));
            }
        };
        try(StandardJavaFileManager fm=compiler.getStandardFileManager(log,Locale.ROOT,StandardCharsets.UTF_8)) {
            fm.setLocationFromPaths(StandardLocation.CLASS_PATH,List.of());
            fm.setLocationFromPaths(StandardLocation.SOURCE_PATH,List.of());
            fm.setLocationFromPaths(StandardLocation.ANNOTATION_PROCESSOR_PATH,List.of());
            var sources=Files.readAllLines(Path.of(args[0]),StandardCharsets.UTF_8).stream().map(Path::of).toList();
            JavacTask task=(JavacTask)compiler.getTask(Writer.nullWriter(),fm,log,
                List.of("-proc:none","-implicit:none","-Xlint:none","-Xmaxerrs","200000","-encoding","UTF-8"),null,
                fm.getJavaFileObjectsFromPaths(sources));
            var units=new ArrayList<CompilationUnitTree>();task.parse().forEach(units::add);
            task.analyze();
            Trees trees=Trees.instance(task);
            for(var unit:units)new Visits(trees,unit,errors.getOrDefault(file(unit),Set.of())).scan(unit,null);
            System.out.println("LCG-JAVAC\t"+units.size()+"\t"+errors.size()+"\t"+reported[0]);
        }
    }
}
