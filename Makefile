.PHONY: install dev build start test typecheck bench docker-build docker-run clean

install:
	npm ci

dev:
	npm run dev

build:
	npm run build

start:
	node dist/index.js

test:
	npm test

typecheck:
	npm run typecheck

bench:
	npm run bench

docker-build:
	docker build -t relayhooks:local .

docker-run:
	docker run --rm -p 8080:8080 -v relayhooks-data:/data relayhooks:local

clean:
	rm -rf dist coverage data
