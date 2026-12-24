package lcg;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import kotlin.Unit;
import org.jetbrains.kotlin.KtIoFileSourceFile;
import org.jetbrains.kotlin.KtNodeTypes;
import org.jetbrains.kotlin.KtRealSourceElementKind;
import org.jetbrains.kotlin.KtSourceElement;
import org.jetbrains.kotlin.KtSourceFile;
import org.jetbrains.kotlin.lexer.KotlinLexer;
import org.jetbrains.kotlin.lexer.KtTokens;
import org.jetbrains.kotlin.backend.common.phaser.PhaseBuildersKt;
import org.jetbrains.kotlin.cli.common.ExitCode;
import org.jetbrains.kotlin.cli.common.arguments.K2JVMCompilerArguments;
import org.jetbrains.kotlin.cli.common.fir.FirDiagnosticsCompilerResultsReporter;
import org.jetbrains.kotlin.cli.common.messages.*;
import org.jetbrains.kotlin.cli.jvm.K2JVMCompiler;
import org.jetbrains.kotlin.cli.pipeline.*;
import org.jetbrains.kotlin.cli.pipeline.jvm.*;
import org.jetbrains.kotlin.config.Services;
import org.jetbrains.kotlin.config.phaser.CompilerPhase;
import org.jetbrains.kotlin.descriptors.Visibilities;
import org.jetbrains.kotlin.diagnostics.DiagnosticReporterFactory;
import org.jetbrains.kotlin.fir.FirModuleDataKt;
import org.jetbrains.kotlin.fir.FirSourceModuleData;
import org.jetbrains.kotlin.fir.contracts.FirResolvedContractDescription;
import org.jetbrains.kotlin.fir.declarations.*;
import org.jetbrains.kotlin.fir.extensions.FirExtensionRegistrar;
import org.jetbrains.kotlin.fir.pipeline.*;
import org.jetbrains.kotlin.fir.resolve.providers.FirProviderKt;
import org.jetbrains.kotlin.fir.resolve.providers.impl.FirProviderImpl;
import org.jetbrains.kotlin.fir.session.FirJvmSessionFactory;
import org.jetbrains.kotlin.util.PerformanceManager;

// This adapter targets the pinned K2 compiler only. All JVM FIR diagnostics,
// plugin checks, platform checks and overload resolution run in the frontend.
// Keep that snapshot immutable. Each edit gets a NEW source session, with the old
// module's library sessions and the unchanged, already resolved source files.
// Never compose two tentative deltas or retain user bytecode.
public final class LcgK2Session extends AbstractCliPipeline<K2JVMCompilerArguments> {
    private static final PrintStream wire=System.out;
    private static final BufferedReader input=new BufferedReader(new InputStreamReader(System.in,StandardCharsets.UTF_8));
    private static final ByteArrayOutputStream buffer=new ByteArrayOutputStream();
    private static final PrintStream events=new PrintStream(buffer,false,StandardCharsets.UTF_8);
    private static boolean started=false;
    private static boolean restart=false;
    private final PerformanceManager manager;
    private JvmFrontendPipelineArtifact front;
    private SingleModuleFrontendOutput original;
    private record Source(FirFile fir,String text,List<Body> blocks) {}
    private static Source source(FirFile f,Path p) throws IOException {
        var blocks=new ArrayList<Body>();
        bodies(f.getDeclarations(),blocks);
        blocks.sort(Comparator.comparingInt(Body::start));
        return new Source(f,Files.readString(p),blocks);
    }
    private final Map<Path,Source> files=new LinkedHashMap<>();
    private final Map<Path,List<String[]>> records=new LinkedHashMap<>();
    private LcgK2Session(K2JVMCompiler compiler){manager=compiler.getDefaultPerformanceManager();}
    @Override public PerformanceManager getDefaultPerformanceManager(){return manager;}

    @Override public CompilerPhase<PipelineContext,ArgumentsPipelineArtifact<K2JVMCompilerArguments>,?> createCompoundPhase(K2JVMCompilerArguments args){
        var first=PhaseBuildersKt.then(JvmConfigurationPipelinePhase.INSTANCE,JvmFrontendPipelinePhase.INSTANCE);
        var plugins=PhaseBuildersKt.then(first,new FrontendFilesForPluginsGenerationPipelinePhase<JvmFrontendPipelineArtifact>());
        return (CompilerPhase<PipelineContext,ArgumentsPipelineArtifact<K2JVMCompilerArguments>,JvmFrontendPipelineArtifact>)(cfg,state,ctx,in)->{
            front=plugins.invoke(cfg,state,ctx,in);
            if(front!=null&&!ctx.getMessageCollector().hasErrors()){
                // Keep the real checked FIR. Lowering it to disposable JVM IR
                // destroys body information. The independent full mode still
                // exercises the complete one-shot compiler and IR hook.
                var reporter=new PrintingMessageCollector(OutputHolder.sink,MessageRenderer.PLAIN_RELATIVE_PATHS,false);
                FirDiagnosticsCompilerResultsReporter.INSTANCE.reportToMessageCollector(front.getDiagnosticCollector(),reporter,false);
                if(!reporter.hasErrors())try { snapshot();serve(); }
                catch(Exception ex){throw new IllegalStateException(ex);}
            }
            return front;
        };
    }
    private static final class OutputHolder {
        private static final PrintStream sink=new PrintStream(OutputStream.nullOutputStream());
    }
    private static void require(boolean ok,String reason){
        if(!ok)throw new Boundary(reason);
    }
    private final Map<String,Path> pathCache=new HashMap<>();
    private Path path(String encoded){
        return pathCache.computeIfAbsent(encoded,s->
            Path.of(new String(Base64.getDecoder().decode(s),StandardCharsets.UTF_8)).toAbsolutePath().normalize());
    }
    private static void send(String status){
        events.flush();
        // Preserve every observed event, including diagnostics and duplicates.
        // Deflate before base64 so repeated absolute paths cross the private
        // pipe once per block instead of once per declaration or use.
        if(buffer.size()<64*1024){
            wire.println(status+"\t"+Base64.getEncoder().encodeToString(buffer.toByteArray()));
        }else{
            var packed=new ByteArrayOutputStream();
            var codec=new java.util.zip.Deflater(java.util.zip.Deflater.BEST_SPEED);
            try(var out=new java.util.zip.DeflaterOutputStream(packed,codec,32768)){
                buffer.writeTo(out);
            }catch(IOException e){throw new UncheckedIOException(e);}
            finally{codec.end();}
            wire.println(status+"\t~"+buffer.size()+"~"+Base64.getEncoder().encodeToString(packed.toByteArray()));
        }
        wire.flush();
        buffer.reset();
    }
    private void snapshot() throws Exception {
        // Kotlin's inline value-class accessor is not a Java identifier.
        var modules=(List<?>)front.getClass().getMethod("getFrontendOutput-QYgrGdg").invoke(front);
        require(modules.size()==1,"multiple modules");
        adopt((SingleModuleFrontendOutput)modules.get(0),null);
    }
    private void adopt(SingleModuleFrontendOutput checked,Set<Path> expected) throws IOException {
        var current=new LinkedHashMap<Path,Source>();
        for(FirFile f:checked.getFir()){
            Path p=Path.of(f.getSourceFile().getPath()).toAbsolutePath().normalize();
            require(current.put(p,source(f,p))==null,"duplicate FIR source");
        }
        require(!current.isEmpty()&&(expected==null?files.isEmpty():expected.equals(current.keySet())),"FIR inventory");
        files.clear();files.putAll(current);
        original=checked;
        records.clear();
        for(String line:buffer.toString(StandardCharsets.UTF_8).split("\\R")){
            if(!line.startsWith("LCG\t"))continue;
            String[] r=line.split("\t",-1);
            require(r.length==9,"invalid checker entry");
            Path src=path(r[2]),dst=path(r[5]);
            if(files.containsKey(src)&&files.containsKey(dst))
                records.computeIfAbsent(src,x->new ArrayList<>()).add(r);
        }
    }
    // Only the last error-free, complete module is a restoration point.
    // The source set, toolchain and private staged files are independently
    // checked in the host. Compare every compiler input again here.
    private boolean sameSources() throws IOException {
        for(var e:files.entrySet())
            if(!e.getValue().text().equals(Files.readString(e.getKey())))return false;
        return true;
    }
    private void verifyRelocation(Set<Path> paths) throws IOException {
        var added=new HashSet<>(paths);
        added.removeAll(files.keySet());
        var removed=new HashSet<>(files.keySet());
        removed.removeAll(paths);
        require(added.size()==1&&removed.size()==1,"relocation size");
        Path old=removed.iterator().next(),next=added.iterator().next();
        require(old.getParent().equals(next.getParent())&&Files.notExists(old)&&
            next.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".kt"),"relocation path");
        for(Path p:paths){
            require(Files.isRegularFile(p,LinkOption.NOFOLLOW_LINKS)&&p.equals(p.toRealPath())&&
                files.get(p.equals(next)?old:p).text().equals(Files.readString(p)),"relocation contents");
        }
    }
    private void serve() throws Exception {
        events.println("LCG-BASE\t"+files.size());
        started=true;
        send("OK");
        boolean rejected=false;
        int fullPasses=0;
        for(String line;(line=input.readLine())!=null;){
            try{
                Set<Path> changed=new LinkedHashSet<>();
                if(line.startsWith("FILES\t")){
                    require(!rejected&&++fullPasses<=8,"new source inventory");
                    for(String item:line.substring(6).split(","))require(changed.add(path(item)),"duplicate path");
                    verifyRelocation(changed);
                    // File names affect JVM facades. Check all Kotlin sources
                    // in a new module, without reusing any previous source FIR.
                    require(!analyze(changed,true),"relocation requires a new project");
                    events.println("LCG-RELOCATED\t"+changed.size());
                    send("SOURCES_OK");
                    continue;
                }
                for(String item:line.split(","))changed.add(path(item));
                require(!changed.isEmpty()&&files.keySet().containsAll(changed),"input set");
                // An obvious signature edit needs the entire module. Avoid
                // first doing a speculative partial pass that cannot commit.
                // If the rejected public change was fully undone, all former
                // dependents have exactly their original declarations. Still
                // rebuild and check the reverted files with K2, in a fresh
                // delta session, against the last successful full module.
                boolean restored=rejected&&sameSources();
                boolean eligible=!rejected||restored;
                for(Path p:changed)if(!mayPatch(files.get(p),Files.readString(p))){eligible=false;break;}
                if(eligible){
                    try{
                        boolean errors=analyze(changed,false);
                        if(restored&&errors)buffer.reset();
                        else{
                            if(restored){
                                events.println("LCG-RECHECK\t"+files.size());
                                rejected=false;
                            }
                            send(errors?"ERRORS":restored?"RECHECK":"OK");
                            continue;
                        }
                    }catch(Boundary uncertain){
                        // Discard every partial observation before the full pass.
                        buffer.reset();
                    }
                }
                require(++fullPasses<=8,"source session restart limit");
                rejected=analyze(new LinkedHashSet<>(files.keySet()),true);
                send(rejected?"SOURCES_ERRORS":"SOURCES_OK");
            }catch(Boundary ex){
                // Discard the tentative result. Leave this pipeline so K2
                // disposes its project and creates a completely new module.
                restart=true;
                return;
            }
        }
    }

    private boolean analyze(Set<Path> changed,boolean whole) throws Exception {
        var owner=FirModuleDataKt.getModuleData(original.getSession());
        var friends=new ArrayList<>(owner.getFriendDependencies());
        // The sole friend is this same module's verified baseline. It restores
        // internal visibility for same-project FIR without changing private scope.
        if(!whole)friends.add(owner);
        var current=new FirSourceModuleData(owner.getName(),owner.getDependencies(),
            owner.getDependsOnDependencies(),friends,owner.getPlatform(),owner.isCommon());
        var project=front.getEnvironment();
        var config=front.getConfiguration();
        var context=new FirJvmSessionFactory.Context(config,project,project.getSearchScopeForProjectLibraries(),false);
        var extensions=FirExtensionRegistrar.Companion.getInstances(project.getProject());
        var session=FirJvmSessionFactory.INSTANCE.createSourceSession(current,project.getSearchScopeForProjectJavaSources(),
            f->null,extensions,config,context,true,true,unused->Unit.INSTANCE);
        var provider=(FirProviderImpl)FirProviderKt.getFirProvider(session);
        List<KtSourceFile> sources=new ArrayList<>();
        if(whole){
            require(changed.size()==files.size(),"incomplete source rebuild");
            for(Path p:changed)sources.add(new KtIoFileSourceFile(p.toFile()));
        }else for(var e:files.entrySet()){
            if(changed.contains(e.getKey()))sources.add(new KtIoFileSourceFile(e.getKey().toFile()));
            else provider.recordFile(e.getValue().fir());
        }
        var diag=DiagnosticReporterFactory.INSTANCE.createPendingReporter();
        var fir=FirUtilsKt.buildFirViaLightTree(session,sources,diag,null);
        var result=FirUtilsKt.resolveAndCheckFir(session,fir,diag);
        ConvertToIrKt.runPlatformCheckers(List.of(result),diag);
        var reporter=new PrintingMessageCollector(events,MessageRenderer.PLAIN_RELATIVE_PATHS,false);
        FirDiagnosticsCompilerResultsReporter.INSTANCE.reportToMessageCollector(diag,reporter,false);
        if(whole){
            // Only the classpath and compiler environment survive a public
            // edit. The new module has no source friends or original FIR.
            var visited=new HashSet<Path>();
            for(FirFile f:result.getFir())
                require(visited.add(Path.of(f.getSourceFile().getPath()).toAbsolutePath().normalize()),"duplicate source");
            require(visited.equals(changed),"incomplete module");
            if(!reporter.hasErrors())adopt(result,changed);
            events.println("LCG-SOURCES\t"+visited.size());
            return reporter.hasErrors();
        }
        Map<Path,List<Span>> spans=new HashMap<>();
        for(FirFile f:result.getFir()){
            Path p=Path.of(f.getSourceFile().getPath()).toAbsolutePath().normalize();
            require(changed.contains(p),"unexpected source");
            spans.put(p,boundary(files.get(p),source(f,p)));
        }
        require(spans.keySet().equals(changed),"incomplete FIR");
        for(var e:records.entrySet()){
            if(changed.contains(e.getKey()))continue;
            for(var row:e.getValue()){
                var map=spans.get(path(row[5]));
                if(map==null||map.isEmpty())events.println(String.join("\t",row));
                else{
                    String[] copy=row.clone();
                    for(int c=6;c<=7;c++)copy[c]=Integer.toString(translate(map,Integer.parseInt(row[c])));
                    events.println(String.join("\t",copy));
                }
            }
        }
        events.println("LCG-DELTA\t"+changed.size());
        return reporter.hasErrors();
    }
    private static final class Boundary extends IllegalArgumentException {
        Boundary(String reason){super(reason);}
    }
    private record Body(int start,int end){}
    private record Span(Body old,Body next){}
    private static int firstToken(String text){
        var lexer=new KotlinLexer();
        lexer.start(text);
        while(lexer.getTokenType()==KtTokens.WHITE_SPACE||lexer.getTokenType()==KtTokens.EOL_COMMENT)
            lexer.advance();
        return lexer.getTokenType()==null?text.length():lexer.getTokenStart();
    }
    // A leading whitespace or // comment change is safe only if the entire
    // remaining source is byte-for-byte identical in K2's UTF-16 coordinates.
    // No KDoc, directive, annotation or interior newline is stripped.
    private static Span leadingTrivia(String before,String after){
        int a=firstToken(before),b=firstToken(after);
        int length=before.length()-a;
        if(length!=after.length()-b||before.startsWith("#!",a)||!before.regionMatches(a,after,b,length))return null;
        return new Span(new Body(0,a),new Body(0,b));
    }
    private static boolean mayPatch(Source old,String text){
        String before=old.text();
        if(text.startsWith(before))return true;
        int i=0,last=Math.min(text.length(),before.length());
        while(i<last&&before.charAt(i)==text.charAt(i))i++;
        for(Body b:old.blocks())if(i>=b.start()&&i<b.end())return true;
        return leadingTrivia(before,text)!=null;
    }
    private static int translate(List<Span> spans,int offset){
        int delta=0;
        for(var span:spans){
            if(offset<span.old.start()||(offset==span.old.start()&&span.old.start()!=0))break;
            require(offset>=span.old.end(),"declaration inside changed body");
            delta=span.next.end()-span.old.end();
        }
        return offset+delta;
    }
    private static void bodies(List<FirDeclaration> list,List<Body> out){
        for(var decl:list){
            if(decl instanceof FirRegularClass cls)bodies(cls.getDeclarations(),out);
            if(!(decl instanceof FirNamedFunction fn)||fn.getBody()==null)continue;
            var status=fn.getStatus();
            var contract=fn.getContractDescription();
            if(status.isInline()||status.isExternal()||status.isExpect()||status.isActual())continue;
            if(contract!=null&&(!(contract instanceof FirResolvedContractDescription r)||
               r.getDiagnostic()!=null||!r.getEffects().isEmpty()||!r.getUnresolvedEffects().isEmpty()))continue;
            KtSourceElement src=fn.getBody().getSource();
            if(src!=null&&src.getKind()==KtRealSourceElementKind.INSTANCE&&src.getElementType()==KtNodeTypes.BLOCK)
                out.add(new Body(src.getStartOffset(),src.getEndOffset()));
        }
    }
    // A newly appended file-private helper cannot change name lookup in an
    // existing declaration if its name appears nowhere in the old module.
    private boolean appended(Source old,Source next){
        if(!next.text().startsWith(old.text())||next.text().length()<=old.text().length())return false;
        int cursor=old.text().length();
        boolean found=false;
        for(var d:next.fir().getDeclarations()){
            var src=d.getSource();
            if(src==null||src.getStartOffset()<cursor)continue;
            if(!(d instanceof FirNamedFunction fn)||fn.getStatus().getVisibility()!=Visibilities.Private.INSTANCE||
               !fn.getAnnotations().isEmpty()||fn.getStatus().isInline()||fn.getReceiverParameter()!=null)return false;
            String name=fn.getName().asString();
            if(!name.matches("[a-zA-Z_][a-zA-Z0-9_]*")||
               !next.text().substring(cursor,src.getStartOffset()).isBlank())return false;
            for(var f:files.values())if(f.text().contains(name))return false;
            cursor=src.getEndOffset();
            found=true;
        }
        return found&&next.text().substring(cursor).isBlank();
    }
    private List<Span> boundary(Source old,Source next){
        if(old.text().equals(next.text())||appended(old,next))return List.of();
        Span prefix=leadingTrivia(old.text(),next.text());
        if(prefix!=null)return List.of(prefix);
        List<Body> a=old.blocks(),b=next.blocks();
        require(a.size()==b.size(),"declarations changed "+a.size()+" to "+b.size());
        int i=0,j=0;
        List<Span> spans=new ArrayList<>();
        for(int n=0;n<a.size();n++){
            var x=a.get(n);var y=b.get(n);
            require(x.start()>=i&&y.start()>=j&&x.end()>x.start()&&y.end()>y.start(),"body bounds");
            require(old.text().substring(i,x.start()).equals(next.text().substring(j,y.start())),"signature changed");
            String before=old.text().substring(x.start(),x.end()),after=next.text().substring(y.start(),y.end());
            if(!before.equals(after)){
                require(before.startsWith("{")&&before.endsWith("}")&&after.startsWith("{")&&after.endsWith("}"),"non-block body");
                spans.add(new Span(x,y));
            }
            i=x.end();j=y.end();
        }
        require(old.text().substring(i).equals(next.text().substring(j)),"outside function body");
        return spans;
    }
    public static void main(String[] args) throws Exception {
        if(!"START".equals(input.readLine()))return;
        System.setOut(events);
        for(int attempt=0;attempt<=4;attempt++){
            restart=false;
            started=false;
            buffer.reset();
            if(attempt>0)events.println("LCG-REBASE\t"+attempt);
            K2JVMCompiler compiler=new K2JVMCompiler();
            var parsed=compiler.createArguments();
            compiler.parseArguments(args,parsed);
            var messages=new PrintingMessageCollector(events,MessageRenderer.PLAIN_RELATIVE_PATHS,false);
            var exit=new LcgK2Session(compiler).execute(parsed,Services.EMPTY,messages);
            if(restart)continue;
            if(!started&&exit==ExitCode.COMPILATION_ERROR&&attempt<4){
                // Keep only the JVM warm, never the rejected module. The next
                // request creates a fresh project and checks every source.
                send("MODULE_ERRORS");
                if(input.readLine()==null)return;
                continue;
            }
            if(!started)send(exit==ExitCode.COMPILATION_ERROR?"INITIAL_ERRORS":"FAIL");
            return;
        }
        buffer.reset();
        events.println("module restart limit");
        send("REBUILD");
    }
}
