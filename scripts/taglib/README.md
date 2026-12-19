How player/taglib/taglib.js is made: node-taglib-sharp 6.0.3 (LGPL-2.1+,
player/taglib/LICENSE) bundled for a frame, with no file system; songs reach
it as bytes (player/taglib/memory-file.js).

    mkdir /var/tmp/music-tags && cd /var/tmp/music-tags
    npm init -y && npm install node-taglib-sharp@6.0.3 esbuild buffer@6 string_decoder@1
    cp -r <this folder> web
    node_modules/.bin/esbuild web/entry.js --bundle --format=esm --platform=browser --minify \
      --legal-comments=none --alias:fs=./web/fs-shim.cjs --alias:path=./web/path-shim.cjs \
      --alias:crypto=./web/crypto-shim.cjs --alias:string_decoder=string_decoder \
      --inject:./web/buffer-global.js --define:global=globalThis --outfile=web/taglib.js
    cp web/taglib.js <music>/player/taglib/taglib.js
