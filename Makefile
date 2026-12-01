.PHONY: test e2e qr

STYLE = @page{margin:1cm}body{font-family:Arial,Helvetica,sans-serif;margin:0;display:flex;flex-wrap:wrap;gap:1cm}figure{margin:0}.sticker{width:5cm;padding:2mm;box-sizing:border-box;border:1px dashed \#999;text-align:center;background:\#fff}.sticker b{display:block;font-size:2.7mm;line-height:1.2;white-space:nowrap;color:\#c62828}.sticker img{display:block;width:4.4cm;margin:1mm auto 0}figcaption{font-size:3mm;color:\#666;text-align:center;margin-top:1mm}

test:
	python3 -m unittest -v test_handler

e2e:
	./e2e.sh

qr:
	@mkdir -p qr
	@terraform output -json sticker_urls | python3 -c 'import json,subprocess,sys; [subprocess.run(["qrencode","-l","H","-s","12","-o",f"qr/{n}.png",u],check=True) and print(f"qr/{n}.png") for n,u in json.load(sys.stdin).items()]'
	@{ printf '<!doctype html><html><head><meta charset="utf-8"><title>Cycling SOS stickers</title><style>%s</style></head><body>' '$(STYLE)'; \
	  for n in $$(terraform output -json sticker_urls | python3 -c 'import json,sys; print(*json.load(sys.stdin))'); do \
	    printf '<figure><div class="sticker"><b>SCAN IN CASE OF ACCIDENT</b><img src="%s.png" alt=""></div><figcaption>%s (cut along the dashed line)</figcaption></figure>' "$$n" "$$n"; \
	  done; echo '</body></html>'; } > qr/print.html && echo qr/print.html
