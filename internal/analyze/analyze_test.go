package analyze

import "testing"

func find(findings []Finding, rule string) *Finding {
	for i := range findings {
		if findings[i].Rule == rule {
			return &findings[i]
		}
	}
	return nil
}

func TestAnalyzeRules(t *testing.T) {
	code := "var x = 1;\n" +
		"console.log(x);\n" +
		"if (x == 1) { debugger; }\n" +
		"eval('1+1');\n" +
		"const apiKey = 'sk-rahasia-panjang-123';\n" +
		"el.innerHTML = nama;\n" +
		"let y: any = 2;\n" +
		"// TODO: selesaikan\n" +
		"if (x === 1 && x !== 2 && x <= 3) {}\n"
	findings := Analyze(code)
	for _, rule := range []string{"no-var", "no-console", "eqeqeq", "no-eval", "hardcoded-secret", "inner-html", "no-any", "todo"} {
		if find(findings, rule) == nil {
			t.Fatalf("aturan %s tidak ditemukan di %+v", rule, findings)
		}
	}
	if f := find(findings, "no-var"); f.Fix == nil || *f.Fix != "let x = 1;" {
		t.Fatalf("fix var = %v", f.Fix)
	}
	if f := find(findings, "no-console"); f.Fix == nil || *f.Fix != "" {
		t.Fatal("fix console.log harus hapus baris (\"\")")
	}
	if f := find(findings, "eqeqeq"); f.Fix == nil || *f.Fix != "if (x === 1) { debugger; }" {
		t.Fatalf("fix == = %q", *f.Fix)
	}
	// ===, !==, <= tidak boleh kena eqeqeq (hanya 1 temuan).
	count := 0
	for _, f := range findings {
		if f.Rule == "eqeqeq" {
			count++
		}
		if f.Rule == "hardcoded-secret" && f.Severity != "error" {
			t.Fatal("secret harus severity error")
		}
	}
	if count != 1 {
		t.Fatalf("eqeqeq = %d, mau 1", count)
	}
}

func TestAnalyzeLongLineAndFunction(t *testing.T) {
	long := "const s = '"
	for len(long) < 150 {
		long += "a"
	}
	long += "';\n"
	if find(Analyze(long), "max-len") == nil {
		t.Fatal("baris >140 harus kena max-len")
	}
	fn := "function besar() {\n"
	for i := 0; i < 60; i++ {
		fn += "  langkah();\n"
	}
	fn += "}\n"
	if find(Analyze(fn), "long-function") == nil {
		t.Fatal("fungsi >50 baris harus kena long-function")
	}
	if got := Analyze("const bersih = 1;\n"); len(got) != 0 {
		t.Fatalf("kode bersih harus tanpa temuan: %+v", got)
	}
}
