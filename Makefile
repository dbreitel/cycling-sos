.PHONY: test e2e qr

test:
	python3 -m unittest -v test_handler

e2e:
	./e2e.sh

qr:
	@mkdir -p qr
	@terraform output -json sticker_urls | python3 -c 'import json,subprocess,sys; [subprocess.run(["qrencode","-l","H","-s","12","-o",f"qr/{n}.png",u],check=True) or print(f"qr/{n}.png") for n,u in json.load(sys.stdin).items()]'
