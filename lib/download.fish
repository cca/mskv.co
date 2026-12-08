#!/usr/bin/env fish
if false # skip this for now
    for url in (cat data/urls.txt)
        set path (string replace https://www.mskv.co/ "" $url)
        echo $path
    end
end

for url in (cat data/img_urls.txt)
    echo $url

    # Drop scheme + host (e.g. https://images.squarespace-cdn.com/)
    set rel_path (string replace -r '^https?://[^/]+/' '' $url)

    # Everything before the final /
    set dir (path dirname $rel_path)

    mkdir -p $dir
    curl -fsSL -o $rel_path $url

    sleep 1
end
