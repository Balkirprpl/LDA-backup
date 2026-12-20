all: update

update:
	git pull
	sudo systemctl restart arena

merge:
	git fetch
	git merge origin/dev
	git push
	sudo systemctl restart arena
