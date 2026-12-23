VERSION ?= 0.4.0
LDFLAGS := -s -w -X main.Version=$(VERSION)
PKG     := ./cmd/squadvoice-server
OUT     := dist/squadvoice-server
# timetzdata: embedded time zones, so TZ=Europe/Budapest works in minimal containers.
BUILD   := CGO_ENABLED=0 go build -trimpath -tags timetzdata -ldflags "$(LDFLAGS)"

.PHONY: all linux-amd64 linux-arm64 windows-amd64 docker test vet clean

all: linux-amd64 linux-arm64 windows-amd64

linux-amd64:
	GOOS=linux GOARCH=amd64 $(BUILD) -o $(OUT)-linux-amd64 $(PKG)

linux-arm64:
	GOOS=linux GOARCH=arm64 $(BUILD) -o $(OUT)-linux-arm64 $(PKG)

windows-amd64:
	GOOS=windows GOARCH=amd64 $(BUILD) -o $(OUT)-windows-amd64.exe $(PKG)

docker:
	docker build --build-arg VERSION=$(VERSION) -t squadvoice-server:$(VERSION) .

test:
	go test ./...

vet:
	go vet ./...

clean:
	rm -rf dist
