package tenant

import (
	"testing"
	"time"
)

func TestSandboxTokenCarriesScopeAndCannotBeUsedAsAccessToken(t *testing.T) {
	principal := Principal{TenantID: "t1", UserID: "u1"}

	raw, err := IssueSandboxToken(
		"secret", principal, []string{"kb-index-1"}, []string{"search.query"}, time.Minute,
	)
	if err != nil {
		t.Fatalf("issue sandbox token: %v", err)
	}

	info, err := ParseSandboxToken("secret", raw)
	if err != nil {
		t.Fatalf("parse sandbox token: %v", err)
	}
	if info.TenantID != "t1" || info.UserID != "u1" {
		t.Fatalf("unexpected principal: %+v", info.Principal)
	}
	if len(info.KBIDs) != 1 || info.KBIDs[0] != "kb-index-1" {
		t.Fatalf("unexpected kb scope: %+v", info.KBIDs)
	}
	if len(info.Tools) != 1 || info.Tools[0] != "search.query" {
		t.Fatalf("unexpected tool scope: %+v", info.Tools)
	}

	if _, err := ParseTokenInfo("secret", raw, TokenTypeAccess); err == nil {
		t.Fatal("sandbox token must not be accepted as an access token")
	}
}

func TestSandboxTokenRejectsWrongSecret(t *testing.T) {
	raw, err := IssueSandboxToken(
		"secret", Principal{TenantID: "t1", UserID: "u1"}, nil, nil, time.Minute,
	)
	if err != nil {
		t.Fatalf("issue sandbox token: %v", err)
	}
	if _, err := ParseSandboxToken("other", raw); err == nil {
		t.Fatal("expected signature verification failure")
	}
}
