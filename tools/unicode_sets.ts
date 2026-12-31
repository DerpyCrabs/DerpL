// bun tools/unicode_sets.ts <extracted UCD.zip with emoji/{emoji,emoji-zwj}-sequences.txt copied to its root>
// https://www.unicode.org/Public/17.0.0/{ucd/UCD.zip,emoji/}
import {readFileSync, writeFileSync} from "node:fs";
import { unicodeData, type UnicodeData } from "./unicode_data";
import { caseTables } from "./unicode_case";
import {join} from "node:path";

export function propertyTables(ucd: UnicodeData, caseSource: string): string {
    const { version: UNICODE_VERSION, digests } = ucd;
    const provenance: string[] = [];
    function rows(file: string): string[][] {
        const data = ucd.read(file+".txt");
        provenance.push("// "+file+".txt "+digests[file+".txt"]);
        return data.split("\n").map(line=>line.split("#")[0].trim()).filter(Boolean).map(line=>line.split(";").map(s=>s.trim()));
    }
    const names = new Map<string,number>(), ranges: number[][] = [[]];
    function property(keys: string[]): number {
        const id = ranges.length;
        ranges.push([]);
        for(const key of keys) names.set(key,id);
        return id;
    }
    function add(id:number, a:number,b=a) { ranges[id].push(a*0x200000+b); }
    function bounds(s:string):[number,number] {
        const [a,b=a]=s.split("..").map(x=>parseInt(x,16));
        return [a,b];
    }
    const aliases = rows("PropertyValueAliases");
    const gc = new Map<string,number>(), sc = new Map<string,number>(), ext = new Map<string,number>();
    for(const [kind,...keys] of aliases) {
        if(kind==="gc") gc.set(keys[0],property(keys.flatMap(k=>[k,"gc="+k,"General_Category="+k])));
        if(kind==="sc") {
            sc.set(keys[0],property(keys.flatMap(k=>["sc="+k,"Script="+k])));
            ext.set(keys[0],property(keys.flatMap(k=>["scx="+k,"Script_Extensions="+k])));
            sc.set(keys[1],sc.get(keys[0])!);
            ext.set(keys[1],ext.get(keys[0])!);
        }
    }
    add(property(["ASCII"]),0,127);
    add(property(["Any"]),0,0x10ffff);
    const assigned=property(["Assigned"]);
    for(const [span,key] of rows("extracted/DerivedGeneralCategory")){
        for(const k of [key,key[0],...(["Lu","Ll","Lt"].includes(key)?["LC"]:[])]) add(gc.get(k)!,...bounds(span));
        if(key!=="Cn") add(assigned,...bounds(span));
    }
    const scripts = Array<string>(0x110000).fill("Zzzz");
    for(const [span,key] of rows("Scripts")){
        const [a,b]=bounds(span);
        scripts.fill(key,a,b+1);
    }
    function scriptRanges(ids:Map<string,number>) {
        for(let i=0,j=0;i<scripts.length;i=j){
            while(scripts[j]===scripts[i]) j++;
            for(const key of scripts[i].split(" ")) add(ids.get(key)!,i,j-1);
        }
    }
    scriptRanges(sc);
    for(const [span,key] of rows("ScriptExtensions")){
        const [a,b]=bounds(span);
        scripts.fill(key,a,b+1);
    }
    scriptRanges(ext);
    const binary="ASCII_Hex_Digit Alphabetic Bidi_Control Bidi_Mirrored Case_Ignorable Cased Changes_When_Casefolded Changes_When_Casemapped Changes_When_Lowercased Changes_When_NFKC_Casefolded Changes_When_Titlecased Changes_When_Uppercased Dash Default_Ignorable_Code_Point Deprecated Diacritic Emoji Emoji_Component Emoji_Modifier Emoji_Modifier_Base Emoji_Presentation Extended_Pictographic Extender Grapheme_Base Grapheme_Extend Hex_Digit IDS_Binary_Operator IDS_Trinary_Operator ID_Continue ID_Start Ideographic Join_Control Logical_Order_Exception Lowercase Math Noncharacter_Code_Point Pattern_Syntax Pattern_White_Space Quotation_Mark Radical Regional_Indicator Sentence_Terminal Soft_Dotted Terminal_Punctuation Unified_Ideograph Uppercase Variation_Selector White_Space XID_Continue XID_Start".split(" ");
    for(const keys of rows("PropertyAliases")) if(binary.includes(keys[1])) property(keys);
    for(const file of ["PropList","DerivedCoreProperties","DerivedNormalizationProps","extracted/DerivedBinaryProperties","emoji/emoji-data"])
        for(const [span,key] of rows(file)) if(binary.includes(key)) add(names.get(key)!,...bounds(span));
    for(const key of binary) if(!ranges[names.get(key)!]?.length) throw Error(key);
    const emoji=property(["RGI_Emoji"]);
    const sequences:number[][]=[];
    for(const file of ["emoji-sequences","emoji-zwj-sequences"]) for(const [span,key] of rows(file)){
        const id=names.get(key)??property([key]);
        if(span.includes(" ")) sequences.push([id,...span.split(" ").map(x=>parseInt(x,16))]);
        else for(const n of [id,emoji]) add(n,...bounds(span));
    }
    const cycles = new Map<number,number>();
    for(const [a,status,b] of rows("CaseFolding")) if(["C","S"].includes(status)){
        const x=parseInt(a,16), y=parseInt(b,16);
        cycles.set(x,cycles.get(y)??y); cycles.set(y,x);
    }
    const table:number[]=[], offsets:number[]=[];
    for(const list of ranges){
        offsets.push(table.length);
        for(const packed of list.sort((a,b)=>a-b)){
            const a=Math.floor(packed/0x200000);
            if(table.length>offsets.at(-1)! && a===table.at(-1)!%0x200000+1) table[table.length-1]+=packed%0x200000-a+1;
            else table.push(packed);
        }
    }
    offsets.push(table.length);
    function array(name:string,values:(number|string)[],type="usize"){
        return "const "+name+": ["+type+"; "+values.length+"] = [\n"+values.map((x,i)=>x+(type==="usize"?"usize":"")+","+(i%8===7?"\n":" ")).join("")+"\n];\n";
    }
    const keys=[...names.keys()].sort();
    const data:number[]=[], starts:number[]=[];
    for(const seq of sequences.sort((a,b)=>{for(let i=1;i<Math.max(a.length,b.length);i++) if(a[i]!==b[i])return (a[i]??-1)-(b[i]??-1);return 0})){
        starts.push(data.length); data.push(...seq);
    }
    starts.push(data.length);
    return "// Generated by tools/unicode_sets.ts from Unicode "+UNICODE_VERSION+". SHA-256\n"+
        caseSource.split("\n").slice(14,19).join("\n")+"\n"+
        provenance.join("\n")+"\n"+
        ("const EMOJI: usize = "+emoji+"usize;\n"+array("KEYS",keys.map(k=>JSON.stringify(k)),"Slice[u8]")+array("IDS",keys.map(k=>names.get(k)!))+array("OFFSETS",offsets)+array("RANGES",table)+array("CYCLES",[...cycles].map(([x,y])=>x*0x200000+y).sort((a,b)=>a-b))+array("STARTS",starts)+array("DATA",data)).replaceAll("const ","pub const ");
}

if (import.meta.main) {
    const ucd = unicodeData(process.argv[2]);
    const core = join(import.meta.dirname, "../std/core");
    const cases = readFileSync(join(core, "unicode_case.derp"), "utf8");
    if (cases !== caseTables(ucd)) {
        throw new Error(`Regenerate unicode_case.derp from the Unicode ${ucd.version} inputs first`);
    }
    writeFileSync(join(core, "unicode_sets_data.derp"), propertyTables(ucd, cases));
}
