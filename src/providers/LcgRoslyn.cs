using System;
using System.IO;
using System.Text;
using System.Linq;
using System.Collections.Generic;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

// The only compiled program is this trusted reader. User sources are parsed
// from an explicit list and passed to the Roslyn semantic model, never emitted.
public static class LcgRoslyn {
    public static void Inspect(string input) {
        var files = File.ReadAllLines(input, Encoding.UTF8);
        var parse = new CSharpParseOptions(LanguageVersion.Latest, kind: SourceCodeKind.Regular);
        var trees = files.Select(file => CSharpSyntaxTree.ParseText(
            File.ReadAllText(file, Encoding.UTF8), parse, file)).ToArray();
        var ids = new Dictionary<SyntaxTree,int>();
        for(int i=0;i<trees.Length;i++) ids[trees[i]]=i;
        var core = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
            "System.Private.CoreLib", "System.Runtime", "System.Collections", "System.Linq", "System.Console",
            "System.Threading.Tasks", "System.Memory", "System.ObjectModel", "System.Collections.Concurrent",
            "System.Private.Uri", "netstandard", "System.Runtime.Extensions", "System.Text.Json"
        };
        var refs = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")).Split(Path.PathSeparator)
            .Where(s=>core.Contains(Path.GetFileNameWithoutExtension(s)))
            .Select(s=>MetadataReference.CreateFromFile(s)).ToList();
        var comp = CSharpCompilation.Create("LocalSnapshot", trees, refs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, concurrentBuild: false));
        var invalid = new HashSet<(int,int)>();
        var problems = new HashSet<int>();
        int errors = 0;
        foreach(var d in comp.GetDiagnostics()) {
            if(d.Severity != DiagnosticSeverity.Error)continue;
            errors++;
            if(!d.Location.IsInSource || !ids.TryGetValue(d.Location.SourceTree,out int n))continue;
            var p = d.Location.GetLineSpan().StartLinePosition;
            problems.Add(n);
            invalid.Add((n,p.Line));
            if(errors<=80)Console.WriteLine("D\t{0}\t{1}\t{2}\t{3}",n,p.Line+1,p.Character+1,d.Id);
        }
        for(int i=0;i<trees.Length;i++){
            var tree = trees[i];
            var model = comp.GetSemanticModel(tree);
            var seen = new HashSet<int>();
            void Record(SyntaxToken token, ISymbol symbol, string role){
                if(symbol==null || token.IsMissing || seen.Contains(token.SpanStart))return;
                if(invalid.Contains((i,token.GetLocation().GetLineSpan().StartLinePosition.Line)))return;
                if(symbol is IMethodSymbol method){
                    if(method.MethodKind==MethodKind.Constructor && method.IsImplicitlyDeclared)
                        symbol=method.ContainingType;
                    else symbol=method.ReducedFrom ?? method;
                }
                if(!(symbol is IMethodSymbol || symbol is IPropertySymbol || symbol is IFieldSymbol ||
                     symbol is IEventSymbol || symbol is INamedTypeSymbol))return;
                var dest = symbol.OriginalDefinition.Locations.Where(x=>x.IsInSource).ToArray();
                if(dest.Length!=1||!ids.TryGetValue(dest[0].SourceTree,out int target))return;
                var at = token.GetLocation().GetLineSpan().StartLinePosition;
                var to = dest[0].GetLineSpan().StartLinePosition;
                if(i==target && at.Equals(to))return;
                if(!seen.Add(token.SpanStart))return;
                var name=Convert.ToBase64String(Encoding.UTF8.GetBytes(token.ValueText));
                Console.WriteLine("B\t{0}\t{1}\t{2}\t{3}\t{4}\t{5}\t{6}\t{7}",
                    i,at.Line+1,at.Character+1,target,to.Line+1,to.Character+1,role,name);
            }
            foreach(var node in tree.GetRoot().DescendantNodes()){
                if(node is InvocationExpressionSyntax call){
                    SimpleNameSyntax name=call.Expression as SimpleNameSyntax;
                    if(call.Expression is MemberAccessExpressionSyntax access)name=access.Name;
                    if(call.Expression is MemberBindingExpressionSyntax binding)name=binding.Name;
                    if(name!=null)Record(name.Identifier,model.GetSymbolInfo(call).Symbol,"call");
                }
                else if(node is ObjectCreationExpressionSyntax ctor){
                    var name=ctor.Type as SimpleNameSyntax;
                    if(ctor.Type is QualifiedNameSyntax q)name=q.Right;
                    if(name!=null)Record(name.Identifier,model.GetSymbolInfo(ctor).Symbol,"call");
                }
                else if(node is SimpleNameSyntax id && !seen.Contains(id.SpanStart))
                    Record(id.Identifier,model.GetSymbolInfo(id).Symbol,"reference");
            }
        }
        Console.WriteLine("OK\t{0}\t{1}\t{2}\t{3}",trees.Length,problems.Count,errors,
            typeof(CSharpCompilation).Assembly.GetName().Version);
    }
}
